import verifiedOfferWarranty from "@/data/verifiedOfferWarranty.json";
import warrantyTable from "@/data/partWarranty.json";

import { getPrebuiltSpecs } from "@/lib/prebuiltSpecs";

const monthsByOffer = verifiedOfferWarranty as Record<string, number>;
const monthsByPart = warrantyTable as Record<string, number>;

/** Used parts are covered for 3 months, matching the store warranty policy. */
export const USED_PART_WARRANTY_MONTHS = 3;
export const NEW_PART_WARRANTY_MONTHS = 12;

/** Warranty months listed by the shop for this catalog part, when we have it. */
export function catalogWarrantyMonths(part: {
  category?: string | null;
  brand?: string | null;
  name?: string | null;
  imageUrl?: string | null;
}): number | null {
  if (!part.category || !part.name) return null;
  const key = `${part.category}|${part.brand ?? ""}|${part.name}`;
  const months = monthsByOffer[`${key}|${part.imageUrl ?? ""}`] ?? monthsByPart[key];
  return typeof months === "number" && months > 0 ? months : null;
}

export function newOrderPartWarranty(part: Parameters<typeof catalogWarrantyMonths>[0]): number {
  return Math.max(NEW_PART_WARRANTY_MONTHS, catalogWarrantyMonths(part) ?? 0);
}

export function prebuiltWarrantyItems(pc: Parameters<typeof getPrebuiltSpecs>[0]) {
  return getPrebuiltSpecs(pc).filter(({ key }) => key !== "CONDITION").map((spec) => ({
    category: spec.key,
    label: spec.value,
    priceMkd: 0,
    qty: 1,
    warrantyMonths: spec.used ? USED_PART_WARRANTY_MONTHS : NEW_PART_WARRANTY_MONTHS,
  }));
}

export function orderItemWarrantyMonths(item: {
  label: string;
  warrantyMonths?: number | null;
  part?: (Parameters<typeof catalogWarrantyMonths>[0] & { brand: string; name: string }) | null;
}): number | null {
  if (item.warrantyMonths != null) return item.warrantyMonths;
  if (item.part) {
    return item.label === `${item.part.brand} ${item.part.name}`
      ? newOrderPartWarranty(item.part)
      : NEW_PART_WARRANTY_MONTHS;
  }
  return /^(Used|Reklama5|Pazar3)\s/i.test(item.label) ? USED_PART_WARRANTY_MONTHS : null;
}
