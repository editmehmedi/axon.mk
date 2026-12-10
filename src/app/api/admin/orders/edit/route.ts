import { after, NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/auth";
import { sendOrderEditedEmail } from "@/lib/email";
import { newOrderPartWarranty } from "@/lib/partWarranty";
import { prisma } from "@/lib/db";
import {
  checkCompatibility,
  isStockCoolerPart,
  MAX_RAM_STICKS,
  MAX_SSD_QTY,
  type CompatPart,
  type CompatSelection,
} from "@/lib/compatibility";
import { inferStoreIdFromImageUrl } from "@/lib/partStores";
import { inferListingPartSpecs } from "@/lib/listingSpecs";
import { BUILDER_STEPS } from "@/lib/constants";

const item = z.union([
  z.object({ itemId: z.string().min(1), qty: z.number().int().min(1).max(Math.max(MAX_RAM_STICKS, MAX_SSD_QTY)) }).strict(),
  z.object({ partId: z.string().min(1), qty: z.number().int().min(1).max(Math.max(MAX_RAM_STICKS, MAX_SSD_QTY)) }).strict(),
]);

const editSchema = z.object({
  orderId: z.string().min(1),
  updatedAt: z.iso.datetime(),
  customerName: z.string().trim().min(2).max(120),
  customerPhone: z.string().trim().min(6).max(50),
  customerEmail: z.union([z.string().trim().email(), z.literal("")]),
  customerAddress: z.string().trim().min(3).max(300),
  city: z.string().trim().min(2).max(120),
  items: z.array(item).min(1).max(8).optional(),
});

class EditError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export async function PATCH(req: Request) {
  try {
    await requireAdmin();
    const data = editSchema.parse(await req.json());
    const notification = await prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: data.orderId },
        include: { items: { include: { part: true } } },
      });
      if (!order) throw new EditError("Order not found.", 404);
      if (order.updatedAt.toISOString() !== data.updatedAt) {
        throw new EditError("This order changed. Refresh it and try again.", 409);
      }
      if (order.status === "HANDED_TO_CARGO" || order.status === "DELIVERED_PAID") {
        throw new EditError("Orders can be edited before they are handed to the courier.", 409);
      }

      const contact = {
        customerName: data.customerName,
        customerPhone: data.customerPhone,
        customerEmail: data.customerEmail || null,
        customerAddress: data.customerAddress,
        city: data.city,
      };
      const contactChanged = (Object.keys(contact) as (keyof typeof contact)[])
        .some((field) => contact[field] !== order[field]);
      if (!contactChanged && !data.items) return null;

      const email = {
        customerEmail: contact.customerEmail,
        customerName: contact.customerName,
        emailLocale: order.emailLocale,
        trackingCode: order.trackingCode,
        totalMkd: order.totalMkd,
        contactChanged,
        partChanges: [] as { before?: string; after?: string }[],
      };
      const changes = await tx.order.updateMany({
        where: { id: order.id, updatedAt: order.updatedAt, status: order.status },
        data: contact,
      });
      if (changes.count !== 1) throw new EditError("This order changed. Refresh it and try again.", 409);
      if (!data.items) return email;
      if (order.type !== "CUSTOM") throw new EditError("Only custom orders can have their parts edited.");

      const oldLines = new Map(order.items.map((line) => [line.id, line]));
      const catalogIds = data.items.flatMap((line) => "partId" in line ? [line.partId] : []);
      const catalog = new Map((await tx.part.findMany({ where: { id: { in: catalogIds } } }))
        .map((part) => [part.id, part]));
      const parts = new Map(order.items.flatMap((line) => line.part ? [[line.part.id, line.part] as const] : []));
      const quantities = new Map<string, number>();
      for (const line of order.items) {
        if (line.partId) quantities.set(line.partId, (quantities.get(line.partId) ?? 0) - line.qty);
      }

      const categories = new Set<string>();
      const lines = data.items.map((requested) => {
        let line;
        if ("itemId" in requested) {
          const old = oldLines.get(requested.itemId);
          if (!old) throw new EditError("An original item could not be found.");
          if (!old.partId && requested.qty !== old.qty) {
            throw new EditError("The quantity of a one-off listing cannot be changed.");
          }
          line = {
            partId: old.partId, category: old.category, label: old.label,
            priceMkd: old.priceMkd, warrantyMonths: old.warrantyMonths,
          };
        } else {
          const next = catalog.get(requested.partId);
          if (!next?.active || isStockCoolerPart(next)) {
            throw new EditError("A replacement part is unavailable.");
          }
          parts.set(next.id, next);
          line = {
            partId: next.id, category: next.category, label: `${next.brand} ${next.name}`,
            priceMkd: next.priceMkd, warrantyMonths: newOrderPartWarranty(next),
          };
        }
        if (categories.has(line.category)) throw new EditError("Use one line per part category.");
        categories.add(line.category);
        const maxQty = line.category === "RAM" ? MAX_RAM_STICKS : line.category === "SSD" ? MAX_SSD_QTY : 1;
        if (requested.qty > maxQty) throw new EditError(`Invalid quantity for ${line.category}.`);
        if (line.partId) quantities.set(line.partId, (quantities.get(line.partId) ?? 0) + requested.qty);
        return { ...line, qty: requested.qty };
      });
      if (!["CPU", "MOTHERBOARD", "CASE"].every((category) => categories.has(category))) {
        throw new EditError("A custom order requires a CPU, motherboard, and case.");
      }

      const previousByCategory = new Map(order.items.map((line) => [line.category, line]));
      const nextByCategory = new Map(lines.map((line) => [line.category, line]));
      for (const category of new Set([...previousByCategory.keys(), ...nextByCategory.keys()])) {
        const before = previousByCategory.get(category);
        const after = nextByCategory.get(category);
        if (before?.partId === after?.partId && before?.label === after?.label &&
            before?.qty === after?.qty && before?.priceMkd === after?.priceMkd) continue;
        email.partChanges.push({
          before: before ? `${before.qty} × ${before.label}` : undefined,
          after: after ? `${after.qty} × ${after.label}` : undefined,
        });
      }
      if (!email.partChanges.length) return contactChanged ? email : null;

      const compatibilityErrors = (rows: typeof lines) => {
        const selection: CompatSelection = {};
        for (const line of rows) {
          if (!(BUILDER_STEPS as readonly string[]).includes(line.category)) continue;
          const part = line.partId ? parts.get(line.partId) : null;
          const selected: CompatPart = {
            id: line.partId ?? line.label,
            category: line.category,
            ...(part ?? inferListingPartSpecs(line.category, line.label, "")),
            name: line.label,
          };
          if (line.category === "SSD") selection.SSD = [selected];
          else selection[line.category as Exclude<keyof CompatSelection, "SSD">] = selected;
        }
        return checkCompatibility(selection, {
          ramQty: rows.find((line) => line.category === "RAM")?.qty ?? 1,
          ssdQty: rows.find((line) => line.category === "SSD")?.qty ?? 1,
        }).filter((issue) => issue.severity === "error").map((issue) => issue.message);
      };
      const previousErrors = new Set(compatibilityErrors(order.items));
      const newErrors = compatibilityErrors(lines).filter((message) => !previousErrors.has(message));
      if (newErrors.length) throw new EditError(newErrors.join(" "));

      for (const [id, delta] of [...quantities].sort(([a], [b]) => a.localeCompare(b))) {
        const part = parts.get(id);
        if (!delta || !part || isStockCoolerPart(part)) continue;
        // Suppliers can sell out independently. Only a supplier refresh can restore their stock.
        const supplierStock = inferStoreIdFromImageUrl(part.imageUrl) || part.imageUrl?.startsWith("/parts/exact/");
        if (delta < 0 && supplierStock) continue;
        const updated = await tx.part.updateMany({
          where: { id, ...(delta > 0 ? { active: true, stock: { gte: delta } } : {}) },
          data: { stock: { decrement: delta } },
        });
        if (!updated.count) throw new EditError(`Not enough stock for ${part.brand} ${part.name}.`, 409);
      }

      const partsCostMkd = lines.reduce((sum, line) => sum + line.priceMkd * line.qty, 0);
      email.totalMkd = partsCostMkd + order.assemblyFeeMkd;
      await tx.order.update({
        where: { id: order.id },
        data: {
          partsCostMkd,
          totalMkd: email.totalMkd,
          items: { deleteMany: {}, create: lines },
          statusHistory: { create: { status: order.status, note: "Order parts updated by admin." } },
        },
      });
      return email;
    });
    if (notification?.customerEmail) {
      after(async () => {
        try {
          await sendOrderEditedEmail(notification);
        } catch (error) {
          console.error("[email] Order edit notification failed", data.orderId, error);
        }
      });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof EditError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Check the contact details and item quantities." }, { status: 400 });
    }
    const message = error instanceof Error ? error.message : "";
    if (message === "UNAUTHORIZED" || message === "FORBIDDEN") {
      return NextResponse.json({ error: message }, { status: message === "UNAUTHORIZED" ? 401 : 403 });
    }
    console.error("[admin order edit]", error);
    return NextResponse.json({ error: "Could not save the order." }, { status: 500 });
  }
}
