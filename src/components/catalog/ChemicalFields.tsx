import { View } from "react-native";

import { TextField } from "@/src/components/ds";
import { spacing } from "@/src/theme/tokens";

export const CHEMICAL_CATEGORY = "TILES CHEMICALS";

export function isTileChemical(specs: Record<string, unknown> | null | undefined): boolean {
  return specs?.product_type === "tiles_chemicals";
}

const fields = [
  { key: "package_weight_kg", label: "Weight per package (kg)", numeric: true },
  { key: "packaging_unit", label: "Packaging unit" },
  { key: "chemical_classification", label: "Chemical classification" },
  { key: "minimum_purchase_quantity", label: "Minimum purchase quantity", numeric: true },
  { key: "offer_rate", label: "Offer rate per package (₹)", numeric: true },
  { key: "usage_notes", label: "Application notes", multiline: true },
] as const;

export type ChemicalDraft = Record<(typeof fields)[number]["key"], string>;

export function editableChemical(specs?: Record<string, unknown> | null): ChemicalDraft {
  return {
    package_weight_kg: String(specs?.package_weight_kg ?? ""),
    packaging_unit: String(specs?.packaging_unit ?? "Bag"),
    chemical_classification: String(specs?.chemical_classification ?? ""),
    minimum_purchase_quantity: String(specs?.minimum_purchase_quantity ?? ""),
    offer_rate: String(specs?.offer_rate ?? ""),
    usage_notes: String(specs?.usage_notes ?? ""),
  };
}

export function parseChemical(draft: ChemicalDraft) {
  const decimal = /^(?:\d+(?:\.\d*)?|\.\d+)$/;
  const kg = draft.package_weight_kg.trim(), packageUnit = draft.packaging_unit.trim();
  const minimum = draft.minimum_purchase_quantity.trim(), offer = draft.offer_rate.trim();
  if (!decimal.test(kg) || !Number.isFinite(Number(kg)) || Number(kg) <= 0 || !packageUnit) {
    throw new Error("Enter a positive package weight and a packaging unit.");
  }
  if (minimum && (!/^\d+$/.test(minimum) || !Number.isSafeInteger(Number(minimum)) || Number(minimum) < 1)) {
    throw new Error("Enter a whole number for the minimum purchase quantity.");
  }
  if (offer && (!decimal.test(offer) || !Number.isFinite(Number(offer)))) {
    throw new Error("Enter a valid offer rate per package.");
  }
  return {
    package_weight_kg: Number(kg), packaging_unit: packageUnit,
    minimum_purchase_quantity: minimum ? Number(minimum) : null,
    offer_rate: offer ? Number(offer) : null,
    chemical_classification: draft.chemical_classification.trim() || null,
    usage_notes: draft.usage_notes.trim() || null,
  };
}

export function ChemicalFields({ value, onChange }: { value: ChemicalDraft; onChange: (draft: ChemicalDraft) => void }) {
  return <View style={{ gap: spacing.md }}>
    {fields.map(field => <TextField key={field.key} label={field.label} value={value[field.key]}
      keyboardType={"numeric" in field ? "decimal-pad" : "default"} multiline={"multiline" in field}
      onChangeText={text => onChange({ ...value, [field.key]: text })} testID={`chemical-${field.key}`} />)}
  </View>;
}
