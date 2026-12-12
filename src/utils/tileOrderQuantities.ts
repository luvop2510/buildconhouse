import type { TileQuantityUnit } from "@/src/components/tiles/tileQuantityUnit";

export type TileQuantities = Partial<Record<TileQuantityUnit, number>>;

export function tileOperationalUnit(unit?: string | null, plural = true) {
  if (unit === "Bag") return plural ? "bags" : "Bag";
  if (unit === "Pieces") return plural ? "pieces" : "Piece";
  if (unit === "Sq. Ft.") return plural ? "sq. ft." : "Sq. Ft.";
  return plural ? "boxes" : "Box";
}

export function tileQuantities<T extends { quantity_unit?: TileQuantityUnit }>(items: T[], quantity: (item: T) => number) {
  const totals: TileQuantities = {};
  for (const item of items) {
    const unit = item.quantity_unit || "Box";
    totals[unit] = (totals[unit] || 0) + (quantity(item) || 0);
  }
  return totals;
}

export function formatTileQuantities(totals: TileQuantities | null | undefined, legacyTotal = 0): string | number {
  if (!totals || Object.keys(totals).length === 0) return legacyTotal;
  const entries = Object.entries(totals);
  const present = entries.filter(([, qty]) => qty > 0);
  return (present.length ? present : entries).map(([unit, qty]) => `${qty} ${tileOperationalUnit(unit)}`).join(" · ");
}
