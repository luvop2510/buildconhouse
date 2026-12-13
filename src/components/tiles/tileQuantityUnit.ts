/** Older square-foot imports stored coverage/rates without an explicit unit. */
export function tileSourcePriceUnit(specs: Record<string, unknown> | null | undefined): unknown {
  return specs?.price_unit || specs?.rate_unit || (specs && ("rate_per_sqft" in specs || "sqft_per_box" in specs) ? "sqft" : undefined);
}

export type TileQuantityUnit = "Box" | "Pieces" | "Sq. Ft." | "Bag";

function normalizedPriceUnit(priceUnit: unknown): string {
  return String(priceUnit || "").toLowerCase().replace(/[._-]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Square-foot rates only convert to a box rate when coverage is available. */
export function tileQuantityUnit(priceUnit: unknown, boxCoverage?: number): TileQuantityUnit {
  const unit = normalizedPriceUnit(priceUnit);
  if (["bag", "bags", "per bag", "per bags"].includes(unit)) return "Bag";
  if (!unit || ["piece", "pieces", "pc", "pcs", "per piece", "per pieces", "per pc", "per pcs", "tile", "per tile"].includes(unit)) return "Pieces";
  if (["sqft", "sq ft", "per sqft", "per sq ft", "per square foot"].includes(unit) && !(boxCoverage && Number.isFinite(boxCoverage) && boxCoverage > 0)) return "Sq. Ft.";
  return "Box";
}

/** Missing pricing units follow the showroom's per-piece default. */
export function tilePriceUnit(priceUnit: unknown): string {
  const unit = normalizedPriceUnit(priceUnit);
  if (!unit) return "per piece";
  if (tileQuantityUnit(unit) === "Pieces") return "per piece";
  if (tileQuantityUnit(unit) === "Bag") return "per bag";
  if (["sqft", "sq ft", "per sqft", "per sq ft", "per square foot"].includes(unit)) return "per sq.ft";
  if (["box", "per box"].includes(unit)) return "per box";
  return "";
}
