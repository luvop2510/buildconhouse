import type { TileQuantityUnit } from "./tileQuantityUnit";

/** A price or quantity edit replaces an earlier manually entered line total. */
export function clearsManualTileTotal(patch: Record<string, unknown>): boolean {
  return ["offerRate", "rateSqft", "rateBox", "boxSqft", "totalBox", "quantityUnit"].some(key => key in patch);
}

export type TilePriceRow = {
  offerRate: string; rateSqft: string; rateBox: string; boxSqft: string; totalBox: string;
  total: string; totalEdited: boolean; quantityUnit: TileQuantityUnit; priceBasis?: "box" | "sqft" | "piece";
  inferredCoverage?: number;
  savedUnitRate?: number;
  savedLineTotal?: number;
  savedDiscountPct?: number;
};
const number = (value: string) => {
  const parsed = Number.parseFloat(value.replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : 0;
};
export function tileBoxesForArea(area: number, coverage: number): number {
  const ratio = area / coverage;
  // Treat floating-point noise at a whole box as an exact fit.
  return Math.ceil(ratio - Math.abs(ratio) * Number.EPSILON);
}

export function tileUnitRate(row: TilePriceRow): number {
  if (row.savedUnitRate != null) return row.savedUnitRate;
  const offer = row.offerRate.trim() ? number(row.offerRate) : number(row.rateSqft);
  if (row.quantityUnit === "Sq. Ft.") return offer;
  const coverage = number(row.boxSqft);
  if (row.quantityUnit === "Box" && row.priceBasis !== "box" && coverage > 0) return Math.round(offer * coverage * 100) / 100;
  return number(row.rateBox) || offer;
}
export function savedTileUnitRate(item: { unit_price?: number | null; rate_box?: number | null }): number | undefined {
  const savedRate = item.unit_price ?? item.rate_box;
  return savedRate == null ? undefined : Number(savedRate);
}
export function tileQuotationBoxRate(row: TilePriceRow): number | null {
  if (row.quantityUnit !== "Box") return null;
  if (row.savedUnitRate != null || number(row.boxSqft) > 0 || row.rateBox.trim() || row.priceBasis === "box") return tileUnitRate(row);
  return null;
}
export function tileRateWithoutCoverage(previous: TilePriceRow, offer: string): string {
  const previousOffer = previous.offerRate.trim() ? number(previous.offerRate) : number(previous.rateSqft);
  const oldBoxRate = number(previous.rateBox);
  const factor = previous.inferredCoverage ?? (previousOffer > 0 && oldBoxRate > 0 ? oldBoxRate / previousOffer : 1);
  const rate = offer.trim() ? number(offer) : number(previous.rateSqft);
  return String(Math.round(rate * factor * 100) / 100);
}
export function tileLineTotal(row: TilePriceRow): number {
  const manual = number(row.total);
  return row.totalEdited && manual > 0 ? manual : row.savedLineTotal ?? Math.round(number(row.totalBox) * tileUnitRate(row) * (1 - (row.savedDiscountPct ?? 0) / 100) * 100) / 100;
}
