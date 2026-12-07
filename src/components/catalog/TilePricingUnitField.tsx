import { View } from "react-native";

import { Text } from "@/src/components/AppText";
import { Dropdown } from "@/src/components/ds";
import { tilePriceUnit, tileSourcePriceUnit } from "@/src/components/tiles/tileQuantityUnit";
import { spacing, type } from "@/src/theme/tokens";

const UNITS = [
  { value: "piece", label: "Per Piece", legacyLabel: "per piece" },
  { value: "sqft", label: "Per Sq. Ft.", legacyLabel: "per sq.ft" },
  { value: "box", label: "Per Box", legacyLabel: "per box" },
] as const;

export type TilePricingUnit = (typeof UNITS)[number]["value"];

export function editableTilePricingUnit(specs: Record<string, unknown> | undefined): string {
  const source = tileSourcePriceUnit(specs);
  return UNITS.find(unit => unit.legacyLabel === tilePriceUnit(source))?.value ?? String(source || "");
}

export function TilePricingUnitField({ value, onChange, disabled, testID }: {
  value: string; onChange: (value: TilePricingUnit) => void; disabled?: boolean; testID: string;
}) {
  return <View style={{ gap: spacing.xs }}>
    <Text style={type.label}>Pricing Unit</Text>
    <Dropdown
      label={UNITS.find(unit => unit.value === value)?.label ?? (value || "Choose a pricing unit")}
      items={UNITS.map(unit => ({ label: unit.label, disabled, onPress: () => onChange(unit.value) }))}
      testID={testID}
    />
  </View>;
}
