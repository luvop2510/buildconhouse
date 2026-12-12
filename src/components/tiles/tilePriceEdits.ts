import type { TileQuantityUnit } from "./tileQuantityUnit";

/** A price or quantity edit replaces an earlier manually entered line total. */
export function clearsManualTileTotal(patch: Record<string, unknown>): boolean {
  return ["offerRate", "rateSqft", "rateBox", "boxSqft", "totalBox", "quantityUnit"].some(key => key in patch);
}

export type TilePriceRow = {
  offerRate: string; rateSqft: string; rateBox: string; boxSqft: string; totalBox: string;
  total: string; totalEdited: boolean; quantityUnit: TileQuantityUnit; priceBasis?: "box" | "sqft" | "piece" | "bag";
  catalogRate?: number | null;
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

export function tileAreaForBoxes(boxes: number, coverage: number): number {
  // Trim multiplication noise before putting the equivalent area in an input.
  return Number((boxes * coverage).toPrecision(15));
}

export function tileUnitRate(row: TilePriceRow): number {
  if (row.savedUnitRate != null) return row.savedUnitRate;
  if (row.quantityUnit === "Bag") return row.offerRate.trim() ? number(row.offerRate) : row.catalogRate ?? 0;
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
export function tileQuotationBoxRate(row: TilePriceRow & { pcsBox: string }): number | null {
  if (row.quantityUnit === "Bag") return null;
  const basis = row.priceBasis ?? (row.quantityUnit === "Pieces" ? "piece" : "sqft");
  const offerText = row.offerRate.trim() || (basis === "sqft" ? row.rateSqft.trim() : "");
  const billsInPriceUnit = (basis === "piece" && row.quantityUnit === "Pieces")
    || (basis === "sqft" && row.quantityUnit === "Sq. Ft.")
    || (basis === "box" && row.quantityUnit === "Box");
  const offer = offerText ? Number(offerText.replace(/,/g, "")) : billsInPriceUnit ? row.savedUnitRate : undefined;
  const packSize = basis === "box" ? 1 : Number(basis === "piece" ? row.pcsBox : row.boxSqft);
  if (offer == null || !Number.isFinite(offer) || offer < 0 || !Number.isFinite(packSize) || packSize <= 0
    || (basis === "piece" && !Number.isInteger(packSize))) return null;
  const result = offer * packSize;
  if (!Number.isFinite(result)) return null;
  const cents = result * 100;
  return Number.isSafeInteger(Math.trunc(cents)) ? Math.round(cents + cents * Number.EPSILON) / 100 : result;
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
