import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "@/src/components/AppText";
import { ProductImage } from "@/src/components/ProductImage";
import { Overlay } from "@/src/design/Overlay";
import { colors, money, radius, spacing, type } from "@/src/theme/tokens";
import { useBuilder } from "../context/BuilderContext";

export function MustBuyAccessorySheet() {
  const { accessoryChoice, resolveAccessoryChoice } = useBuilder();
  if (!accessoryChoice) return null;
  const step = accessoryChoice.selected.length;
  const group = accessoryChoice.groups[step];
  const hasMultipleSteps = accessoryChoice.groups.length > 1;
  return (
    <Overlay
      open onClose={() => resolveAccessoryChoice()}
      title="Choose a required accessory"
      subtitle={[accessoryChoice.productName, hasMultipleSteps ? `${step + 1} of ${accessoryChoice.groups.length}` : ""].filter(Boolean).join(" · ")}
      testID="must-buy-accessory-sheet"
    >
      <Text style={type.bodyStrong}>{group.label}</Text>
      {group.unresolved.length ? <Text style={type.caption}>Unavailable · {group.unresolved.join(", ")}</Text> : null}
      {group.options.map((part) => (
        <Pressable
          key={part.product_id}
          accessibilityRole="button"
          accessibilityLabel={`Choose ${part.name}, ${part.sku}, ${money(part.unit_price)}`}
          onPress={() => resolveAccessoryChoice(part.product_id, step)}
          style={({ pressed }) => [styles.option, pressed && { backgroundColor: colors.surfaceSecondary }]}
          testID={`must-buy-option-${part.sku}`}
        >
          <ProductImage source={part.image || undefined} fallbackLabel={part.sku} style={styles.image} contentFit="contain" />
          <View style={styles.details}>
            <Text style={type.titleSm}>{part.name}</Text>
            <Text style={type.caption}>{[part.sku, part.finish].filter(Boolean).join(" · ")}</Text>
            <Text style={type.body}>{money(part.unit_price)}</Text>
          </View>
        </Pressable>
      ))}
    </Overlay>
  );
}

const styles = StyleSheet.create({
  option: {
    flexDirection: "row", alignItems: "center", gap: spacing.md, minHeight: 64,
    padding: spacing.sm, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border,
  },
  image: { width: 52, height: 52, borderRadius: radius.sm },
  details: { flex: 1, minWidth: 0, gap: 2 },
});
