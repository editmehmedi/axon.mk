"use client";

import { useState, type FormEvent } from "react";
import { BUILDER_STEPS, formatMkd } from "@/lib/constants";
import { isStockCoolerPart, MAX_RAM_STICKS, MAX_SSD_QTY } from "@/lib/compatibility";
import { useI18n } from "@/components/LanguageProvider";

type Line = {
  id: string;
  partId: string | null;
  category: string;
  label: string;
  priceMkd: number;
  qty: number;
};

type Part = {
  id: string;
  category: string;
  name: string;
  brand: string;
  priceMkd: number;
  stock: number;
  active?: boolean;
};

type Order = {
  id: string;
  updatedAt: string;
  type: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  customerAddress: string;
  city: string;
  assemblyFeeMkd: number;
  totalMkd: number;
  items: Line[];
};

type Selection = Record<string, { value: string; qty: number }>;

export function AdminOrderEditor({ order, parts, onClose, onSaved }: {
  order: Order;
  parts: Part[];
  onClose: () => void;
  onSaved: (partsChanged: boolean) => void;
}) {
  const { t } = useI18n();
  const [contact, setContact] = useState({
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    customerEmail: order.customerEmail ?? "",
    customerAddress: order.customerAddress,
    city: order.city,
  });
  const [selection, setSelection] = useState<Selection>(() => Object.fromEntries(
    order.items.map((line) => [line.category, { value: `item:${line.id}`, qty: line.qty }]),
  ));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const custom = order.type === "CUSTOM";

  const selected = Object.values(selection).filter(({ value }) => Boolean(value));
  const partsChanged = custom && (selected.length !== order.items.length || order.items.some(
    (line) => selection[line.category]?.value !== `item:${line.id}` || selection[line.category]?.qty !== line.qty,
  ));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const items = selected.map(({ value, qty }) => value.startsWith("item:")
      ? { itemId: value.slice(5), qty }
      : { partId: value, qty });
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/admin/orders/edit", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          orderId: order.id,
          updatedAt: order.updatedAt,
          ...contact,
          ...(partsChanged ? { items } : {}),
        }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || t("admin.orderEditFailed"));
      onSaved(partsChanged);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("admin.orderEditFailed"));
    } finally {
      setSaving(false);
    }
  }

  const total = Object.values(selection).reduce((sum, { value, qty }) => {
    const price = value.startsWith("item:")
      ? order.items.find((line) => `item:${line.id}` === value)?.priceMkd
      : parts.find((part) => part.id === value)?.priceMkd;
    return sum + (price ?? 0) * qty;
  }, order.assemblyFeeMkd);

  return (
    <form className="mt-4 space-y-4 rounded-xl border border-[var(--border)] p-4" onSubmit={save}>
      <div className="grid gap-3 sm:grid-cols-2">
        {([
          ["customerName", "checkout.name", "text"],
          ["customerPhone", "checkout.phone", "tel"],
          ["customerEmail", "checkout.email", "email"],
          ["customerAddress", "checkout.address", "text"],
          ["city", "checkout.city", "text"],
        ] as const).map(([field, label, type]) => (
          <label key={field} className="space-y-1 text-sm">
            <span>{t(label)}</span>
            <input
              className="input"
              type={type}
              required={field !== "customerEmail"}
              value={contact[field]}
              onChange={(event) => setContact({ ...contact, [field]: event.target.value })}
            />
          </label>
        ))}
      </div>
      {custom && (
        <div className="space-y-2">
          {BUILDER_STEPS.map((category) => {
            const original = order.items.find((line) => line.category === category);
            const current = selection[category] ?? { value: "", qty: 1 };
            const options = parts.filter((part) =>
              part.category === category && part.stock > 0 && part.active &&
              part.id !== original?.partId && !isStockCoolerPart(part),
            );
            const maxQty = category === "RAM" ? MAX_RAM_STICKS : category === "SSD" ? MAX_SSD_QTY : 1;
            return (
              <div key={category} className="grid grid-cols-[minmax(0,1fr)_4rem] items-end gap-2">
                <label className="min-w-0 space-y-1 text-sm">
                  <span>{t(`sell.cat.${category}`)}</span>
                  <select
                    className="input min-w-0"
                    value={current.value}
                    onChange={(event) => setSelection({
                      ...selection,
                      [category]: { value: event.target.value, qty: original && event.target.value === `item:${original.id}` ? original.qty : 1 },
                    })}
                  >
                    <option value="">{t("builder.none")}</option>
                    {original && <option value={`item:${original.id}`}>{original.label} · {formatMkd(original.priceMkd)}</option>}
                    {options.map((part) => (
                      <option key={part.id} value={part.id}>
                        {part.brand} {part.name} · {formatMkd(part.priceMkd)}
                      </option>
                    ))}
                  </select>
                </label>
                {maxQty > 1 && current.value && (
                  <input
                    className="input"
                    type="number"
                    aria-label={`${t(`sell.cat.${category}`)} · ${t("builder.quantity")}`}
                    min={1}
                    max={maxQty}
                    required
                    disabled={current.value.startsWith("item:") && !original?.partId}
                    value={current.qty || ""}
                    onChange={(event) => setSelection({
                      ...selection,
                      [category]: { value: current.value, qty: Number(event.target.value) },
                    })}
                  />
                )}
              </div>
            );
          })}
          <p className="text-sm font-semibold">{t("checkout.total")} · {formatMkd(partsChanged ? total : order.totalMkd)}</p>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary" type="submit" disabled={saving}>{t("admin.save")}</button>
        <button className="btn btn-ghost" type="button" disabled={saving} onClick={onClose}>{t("admin.cancel")}</button>
      </div>
    </form>
  );
}
