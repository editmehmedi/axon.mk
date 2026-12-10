import { NextResponse } from "next/server";
import {
  NEW_PART_WARRANTY_MONTHS,
  USED_PART_WARRANTY_MONTHS,
  newOrderPartWarranty,
  prebuiltWarrantyItems,
} from "@/lib/partWarranty";
import { prisma } from "@/lib/db";

export async function GET(req: Request) {
  const code = new URL(req.url).searchParams.get("code")?.trim();
  if (!code) {
    return NextResponse.json({ error: "Missing code" }, { status: 400 });
  }

  const order = await prisma.order.findFirst({
    where: {
      OR: [{ trackingCode: code.toUpperCase() }, { cargoCode: code }],
    },
    include: {
      prebuilt: true,
      items: { include: { part: { select: { brand: true, name: true, category: true, imageUrl: true } } } },
      statusHistory: { orderBy: { createdAt: "asc" } },
    },
  });

  if (!order) {
    return NextResponse.json({ error: "Не е пронајдена" }, { status: 404 });
  }

  const items = order.items.length
    ? order.items.map(({ part, ...item }) => ({
        ...item,
        warrantyMonths: item.warrantyMonths ?? (
          part
            ? item.label === `${part.brand} ${part.name}`
              ? newOrderPartWarranty(part)
              : NEW_PART_WARRANTY_MONTHS
            : /^(Used|Reklama5|Pazar3)\s/i.test(item.label)
              ? USED_PART_WARRANTY_MONTHS
              : null
        ),
      }))
    : order.prebuilt ? prebuiltWarrantyItems(order.prebuilt) : [];

  return NextResponse.json({
    order: {
      trackingCode: order.trackingCode,
      cargoCode: order.cargoCode,
      status: order.status,
      type: order.type,
      totalMkd: order.totalMkd,
      customerName: order.customerName,
      prebuilt: order.prebuilt,
      items,
      statusHistory: order.statusHistory,
      createdAt: order.createdAt,
    },
  });
}
