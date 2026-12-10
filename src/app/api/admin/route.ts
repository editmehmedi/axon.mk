import { after, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireAdmin, requireHeadAdmin } from "@/lib/auth";
import { generateCargoCode, ORDER_STATUSES } from "@/lib/constants";
import { orderItemWarrantyMonths, prebuiltWarrantyItems } from "@/lib/partWarranty";
import { sendOrderStatusEmail } from "@/lib/email";

const statusSchema = z.object({
  orderId: z.string(),
  status: z.enum([
    "VERIFICATION",
    "PARTS_SOURCED",
    "BUILDING",
    "HANDED_TO_CARGO",
    "DELIVERED_PAID",
  ]),
  note: z.string().optional(),
  markVerified: z.boolean().optional(),
  generateCargo: z.boolean().optional(),
});

export async function PATCH(req: Request) {
  try {
    await requireAdmin();
    const data = statusSchema.parse(await req.json());

    const order = await prisma.order.findUnique({ where: { id: data.orderId } });
    if (!order) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const cargoCode =
      data.generateCargo || data.status === "HANDED_TO_CARGO"
        ? order.cargoCode || generateCargoCode()
        : order.cargoCode;

    const updated = await prisma.order.update({
      where: { id: data.orderId, status: order.status },
      data: {
        status: data.status,
        cargoCode,
        verifiedAt: data.markVerified || data.status !== "VERIFICATION" ? new Date() : order.verifiedAt,
        statusHistory: {
          create: {
            status: data.status,
            note: data.note || `Статус ажуриран на ${data.status}`,
          },
        },
      },
      include: { statusHistory: { orderBy: { createdAt: "asc" } } },
    });

    if (
      updated.emailStatusUpdates &&
      updated.customerEmail &&
      ORDER_STATUSES.indexOf(updated.status) > ORDER_STATUSES.indexOf(order.status)
    ) {
      after(async () => {
        try {
          await sendOrderStatusEmail(updated);
        } catch (error) {
          console.error("[email] Order status notification failed", updated.id, updated.status, error);
        }
      });
    }

    return NextResponse.json({ order: updated });
  } catch (e) {
    if (e && typeof e === "object" && "code" in e && e.code === "P2025") {
      return NextResponse.json({ error: "Order changed. Refresh and try again." }, { status: 409 });
    }
    const msg = e instanceof Error ? e.message : "Error";
    const status = msg === "UNAUTHORIZED" ? 401 : msg === "FORBIDDEN" ? 403 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

export async function GET() {
  try {
    await requireAdmin();
    const [orders, parts, prebuilts, users, settings] = await Promise.all([
      prisma.order.findMany({
        orderBy: { createdAt: "desc" },
        include: { prebuilt: true, items: { include: { part: { select: { imageUrl: true } } } } },
      }),
      prisma.part.findMany({ orderBy: { category: "asc" } }),
      prisma.prebuilt.findMany({ orderBy: { priceMkd: "asc" } }),
      prisma.user.findMany({
        select: { id: true, email: true, name: true, role: true, phone: true, isHeadAdmin: true },
      }),
      prisma.siteSettings.findUnique({ where: { id: 1 } }),
    ]);

    const revenue = orders
      .filter((o) => o.status === "DELIVERED_PAID")
      .reduce((s, o) => s + o.totalMkd, 0);

    const partsById = new Map(parts.map((part) => [part.id, part]));
    return NextResponse.json({
      orders: orders.map((order) => {
        const items = order.items.map((item) => ({
          ...item,
          warrantyMonths: orderItemWarrantyMonths({
            ...item,
            part: item.partId ? partsById.get(item.partId) : null,
          }),
        }));
        return {
          ...order,
          items,
          prebuiltSpecs: order.type === "PREBUILT" && items.length === 0 && order.prebuilt
            ? prebuiltWarrantyItems(order.prebuilt)
            : undefined,
        };
      }),
      parts,
      prebuilts,
      users,
      settings,
      analytics: {
        revenue,
        orderCount: orders.length,
        byStatus: Object.fromEntries(
          ORDER_STATUSES.map((s) => [s, orders.filter((o) => o.status === s).length])
        ),
      },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Error";
    const status = msg === "UNAUTHORIZED" ? 401 : msg === "FORBIDDEN" ? 403 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

const settingsSchema = z.object({
  assemblyFeeMkd: z.number().int().min(0),
  companyName: z.string().trim().min(1).max(80).optional(),
  supportPhone: z.string().trim().max(40).optional(),
  supportViber: z.string().trim().max(40).optional(),
});

export async function PUT(req: Request) {
  try {
    await requireHeadAdmin();
    const data = settingsSchema.parse(await req.json());
    const settings = await prisma.siteSettings.update({
      where: { id: 1 },
      data: {
        assemblyFeeMkd: data.assemblyFeeMkd,
        ...(data.companyName != null ? { companyName: data.companyName } : {}),
        ...(data.supportPhone != null ? { supportPhone: data.supportPhone } : {}),
        ...(data.supportViber != null ? { supportViber: data.supportViber } : {}),
      },
    });
    return NextResponse.json({ settings });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Error";
    const status = msg === "UNAUTHORIZED" ? 401 : msg === "FORBIDDEN" ? 403 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}

const deleteOrderSchema = z.object({
  orderId: z.string().min(1),
});

export async function DELETE(req: Request) {
  try {
    await requireAdmin();
    const data = deleteOrderSchema.parse(await req.json());
    const order = await prisma.order.findUnique({ where: { id: data.orderId } });
    if (!order) return NextResponse.json({ error: "Not found" }, { status: 404 });

    await prisma.order.delete({ where: { id: data.orderId } });
    return NextResponse.json({ ok: true, trackingCode: order.trackingCode });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Error";
    const status = msg === "UNAUTHORIZED" ? 401 : msg === "FORBIDDEN" ? 403 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}
