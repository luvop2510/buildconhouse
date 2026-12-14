import { Overlay } from "@/src/design/Overlay";
// TilesProductPicker — a mobile-first catalog for adding a tile to a document.
//
// This intentionally shares the same search API and media resolver as the
// sanitary quotation builder. The old text-only dialog forced workers through
// a one-result-at-a-time flow; phones use spacious landscape product rows and
// wider picker layouts use a measured grid with direct add.
import Feather from "@expo/vector-icons/Feather";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Platform, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { Text, TextInput } from "@/src/components/AppText";
import { SafeAreaView } from "react-native-safe-area-context";

import { api } from "@/src/api/client";
import { ProductImage } from "@/src/components/ProductImage";
import { CHEMICAL_CATEGORY, isTileChemical } from "@/src/components/catalog/ChemicalFields";
import { toast } from "@/src/components/Toast";
import { productImageList } from "@/src/components/quotation/helpers/media";
import type { Product, ProductVariant } from "@/src/components/quotation/helpers/types";
import { colors, money, radius, spacing } from "@/src/theme/tokens";
import { catalogGridRows, catalogPageProgress, fetchCatalogPage, mergeCatalogPage } from "@/src/services/catalogService";
import { isNearScrollEnd } from "@/src/utils/scrollEnd";

import { TILE_IMAGE_ASPECT_RATIO, tilesPickerColumns } from "./tilePresentation";
import { tilePickerHistory } from "./tilePickerHistory";
import { tileProductName } from "./tileProductName";
import { tilePriceUnit, tileSourcePriceUnit } from "./tileQuantityUnit";

const PAGE_SIZE = 24;

export type ProductHistory = {
  size: string | null; rate_sqft: number | null; rate_box: number | null;
  pcs_per_box: string | null; box_sqft: number | null;
  price_basis?: string | null;
};

function tileSizes(product: Product): string[] {
  return [...new Set((product.available_sizes || []).map((size) => String(size || "").trim()).filter(Boolean))];
}

export function TilesProductPicker({
  open, onClose, onPick, customerId, allowChemicals = false,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (product: Product, history?: ProductHistory) => boolean;
  customerId?: string | null;
  allowChemicals?: boolean;
}) {
  const { width } = useWindowDimensions();
  const [pickerWidth, setPickerWidth] = useState(0);
  const availableWidth = pickerWidth || width;
  const columns = tilesPickerColumns(availableWidth);
  const cardWidth = (availableWidth - spacing.lg * 2 - spacing.md * (columns - 1)) / columns;
  const isPhonePicker = columns === 1;
  const [query, setQuery] = useState("");
  const [chemicalsOnly, setChemicalsOnly] = useState(false);
  const [chemicalCategoryIds, setChemicalCategoryIds] = useState<string[]>([]);
  const [results, setResults] = useState<Product[]>([]);
  const [resultsAreChemicals, setResultsAreChemicals] = useState(false);
  const resultsMatchScope = chemicalsOnly === resultsAreChemicals;
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const requestId = useRef(0);
  const openedRef = useRef(false);
  const nextOffset = useRef(0);
  const pendingPage = useRef<number | null>(null);
  const queryContext = useRef({ query, open, customerId, chemicalsOnly, chemicalCategoryIds });
  queryContext.current = { query, open, customerId, chemicalsOnly, chemicalCategoryIds };
  const selection = useRef<AbortController | null>(null);
  const [choosing, setChoosing] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    selection.current?.abort();
    selection.current = null;
    setChoosing(false);
    return () => { selection.current?.abort(); selection.current = null; };
  }, [open, customerId, chemicalsOnly]);
  useEffect(() => {
    if (!open || !allowChemicals) return;
    const controller = new AbortController();
    void api.get<{ id: string; name: string }[]>("/categories", { floorId: "ground-floor", signal: controller.signal })
      .then(categories => {
        if (!controller.signal.aborted) setChemicalCategoryIds(categories
          .filter(category => category.name.trim().toUpperCase() === CHEMICAL_CATEGORY)
          .map(category => category.id));
      }).catch(() => { /* Product and brand search remain available. */ });
    return () => controller.abort();
  }, [open, allowChemicals]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; requestId.current += 1; }; }, []);

  const search = useCallback(async (q: string, skip = 0) => {
    if (!mounted.current || !queryContext.current.open || q !== queryContext.current.query || (skip > 0 && pendingPage.current !== null)) return;
    const scopedChemicals = queryContext.current.chemicalsOnly;
    const isCurrent = () => mounted.current && queryContext.current.open && q === queryContext.current.query
      && scopedChemicals === queryContext.current.chemicalsOnly;
    const id = ++requestId.current;
    pendingPage.current = id;
    if (skip === 0) { nextOffset.current = 0; setHasMore(false); setLoading(true); }
    else setLoadingMore(true);
    if (skip === 0) setLoadError(null);
    try {
      const res = await fetchCatalogPage<Product>({ mode: "products", q, sort: "popular",
        categoryIds: scopedChemicals ? queryContext.current.chemicalCategoryIds : undefined,
      }, skip, PAGE_SIZE, { floorId: "ground-floor" });
      if (!isCurrent() || id !== requestId.current) return;
      const items = res.items || [];
      setResults((current) => skip === 0 ? items : mergeCatalogPage(current, items));
      setResultsAreChemicals(scopedChemicals);
      const progress = catalogPageProgress(skip, items.length, res.total || 0);
      nextOffset.current = progress.nextSkip;
      setHasMore(progress.hasMore);
      setTotal(res.total || 0);
    } catch (error: any) {
      if (isCurrent() && id === requestId.current) {
        setLoadError(error?.detail || "Could not load the tile catalog. Check your connection and try again.");
      }
    } finally {
      if (pendingPage.current === id) pendingPage.current = null;
      if (isCurrent() && id === requestId.current) { setLoading(false); setLoadingMore(false); }
    }
  }, []);

  useEffect(() => {
    // Revoke earlier responses as soon as typing/closing begins, before the
    // debounce. A response in that interval must not restore obsolete cards.
    requestId.current += 1;
    pendingPage.current = null;
    setLoadingMore(false);
    setHasMore(false);
    if (!open) {
      openedRef.current = false;
      setChemicalsOnly(false);
      return;
    }
    // Opening with a prior query should first clear the input; the following
    // effect run performs one fresh initial search rather than racing it.
    if (!openedRef.current) {
      openedRef.current = true;
      if (query) setQuery("");
      else void search("");
      return;
    }
    const debounce = setTimeout(() => { void search(query); }, 180);
    return () => { clearTimeout(debounce); requestId.current += 1; pendingPage.current = null; };
  }, [query, open, search, chemicalsOnly]);

  const pick = useCallback(async (product: Product, size?: string) => {
    if (selection.current || !mounted.current || !queryContext.current.open) return;
    const controller = new AbortController();
    selection.current = controller;
    setChoosing(true);
    const current = () => mounted.current && queryContext.current.open && queryContext.current.customerId === customerId && !controller.signal.aborted && selection.current === controller;
    void Haptics.selectionAsync().catch(() => {});
    try {
      let selected = product;
      if (size) {
        const resolution = await api.get<{ product: Product }>(`/products/${product.id}/size-variants?size=${encodeURIComponent(size)}`, { floorId: "ground-floor", signal: controller.signal });
        selected = resolution.product;
      }
      if (!current()) return;
      const history = customerId && !size && !isTileChemical(selected.specs)
        ? await tilePickerHistory(signal => api.get<{ found: boolean } & Partial<ProductHistory>>(
          `/quotations/tiles/product-history?customer_id=${encodeURIComponent(customerId)}&product_id=${encodeURIComponent(selected.id)}`,
          { floorId: "ground-floor", signal },
        ), controller.signal)
        : undefined;
      if (!current()) return;
      const added = onPick(selected, history?.found ? {
        size: history.size ?? null, rate_sqft: history.rate_sqft ?? null,
        rate_box: history.rate_box ?? null, pcs_per_box: history.pcs_per_box ?? null,
        box_sqft: history.box_sqft ?? null,
        price_basis: history.price_basis,
      } : undefined);
      if (added) onClose();
    } catch (error: any) {
      if (current()) toast.error(error?.detail || "That tile size could not be loaded. Please try again.");
    } finally {
      if (selection.current === controller) {
        selection.current = null;
        if (mounted.current) setChoosing(false);
      }
    }
  }, [customerId, onClose, onPick]);

  const loadMore = useCallback(() => {
    if (resultsMatchScope && queryContext.current.open && queryContext.current.query === query && !loading && !loadingMore && hasMore) void search(query, nextOffset.current);
  }, [hasMore, loading, loadingMore, query, resultsMatchScope, search]);

  const title = allowChemicals ? "Add products" : "Add tiles";
  return (
    <Overlay open={open} onClose={onClose} title={title} presentation="fullscreen" scroll={false} header={false}>
      <SafeAreaView style={styles.screen} edges={[]} onLayout={(event) => setPickerWidth(event.nativeEvent.layout.width)}>
        <View style={styles.header}>
          <Pressable onPress={onClose} hitSlop={12} style={styles.close} testID="tiles-picker-close" accessibilityRole="button" accessibilityLabel="Close catalog">
            <Feather name="x" size={21} color={colors.onSurface} />
          </Pressable>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.title}>{title}</Text>
            <Text style={styles.subtitle}>{resultsMatchScope && total > 0 ? `${total.toLocaleString("en-IN")} products · ` : ""}Choose a product to add it to this document</Text>
          </View>
        </View>
        <View {...(Platform.OS === "web" ? { dataSet: { fieldShell: "true" } } : {})} style={styles.searchWrap}>
          <Feather name="search" size={17} color={colors.onSurfaceMuted} />
          <TextInput
            autoFocus
            value={query}
            onChangeText={setQuery}
            placeholder={allowChemicals ? "Search SKU, product name or brand" : "Search SKU, tile name or brand"}
            accessibilityLabel="Search tile catalog"
            placeholderTextColor={colors.onSurfaceMuted}
            style={styles.input}
            returnKeyType="search"
            testID="tiles-picker-search"
          />
          {query ? <Pressable onPress={() => setQuery("")} style={styles.clearSearch} accessibilityRole="button" accessibilityLabel="Clear search"><Feather name="x-circle" size={17} color={colors.onSurfaceMuted} /></Pressable> : null}
          {loading || choosing ? <ActivityIndicator size="small" color={colors.brand} /> : null}
        </View>
        {allowChemicals && chemicalCategoryIds.length > 0 ? (
          <View style={[styles.sizeChoices, { paddingHorizontal: spacing.lg, paddingBottom: spacing.sm }]}>
            {([["All products", false], ["Tiles Chemicals", true]] as const).map(([label, selected]) => (
              <Pressable key={label} accessibilityRole="button" accessibilityState={{ selected: chemicalsOnly === selected }}
                style={[styles.sizeChoice, styles.catalogFilter, chemicalsOnly === selected && styles.sizeChoiceCurrent]}
                onPress={() => setChemicalsOnly(selected)}>
                <Text style={[styles.sizeChoiceText, chemicalsOnly === selected && styles.sizeChoiceTextCurrent]}>{label}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        <FlatList
          key={`tiles-picker-${columns}`}
          data={!resultsMatchScope ? [] : allowChemicals ? results : results.filter(p => !isTileChemical(p.specs))}
          keyExtractor={(product) => product.id}
          numColumns={columns}
          columnWrapperStyle={columns > 1 ? styles.gridRow : undefined}
          contentContainerStyle={styles.grid}
          keyboardShouldPersistTaps="handled"
          renderItem={({ item }) => (
            <TileCatalogCard
              product={item}
              compact={isPhonePicker}
              cardWidth={cardWidth}
              onPress={() => void pick(item)}
              onPickSize={(size) => void pick(item, size)}
              onPickVariant={(variant) => void pick(variant)}
            />
          )}
          initialNumToRender={catalogGridRows(columns, 8)}
          maxToRenderPerBatch={catalogGridRows(columns, 8)}
          windowSize={5}
          removeClippedSubviews={Platform.OS !== "web"}
          onEndReached={loadMore}
          onEndReachedThreshold={0.5}
          onScroll={(event) => { if (isNearScrollEnd(event.nativeEvent, 0.5)) loadMore(); }}
          scrollEventThrottle={50}
          ListEmptyComponent={!loading && !loadError ? <Text style={styles.empty}>No products match “{query}”. Try another search.</Text> : null}
          ListFooterComponent={loadingMore ? <ActivityIndicator style={{ paddingVertical: spacing.lg }} color={colors.brand} /> : null}
        />
        {loadError ? (
          <View style={styles.errorNotice} accessibilityLiveRegion="polite">
            <Text style={styles.errorText}>{loadError}</Text>
            <Pressable
              onPress={() => void search(query)}
              accessibilityRole="button"
              accessibilityLabel="Retry loading tile catalog"
              style={styles.retryButton}
            >
              <Feather name="refresh-cw" size={14} color={colors.error} />
              <Text style={styles.retryText}>Retry</Text>
            </Pressable>
          </View>
        ) : null}
      </SafeAreaView>
    </Overlay>
  );
}

function TileCatalogCard({
  product, compact, cardWidth, onPress, onPickSize, onPickVariant,
}: {
  product: Product; compact: boolean; cardWidth: number; onPress: () => void; onPickSize: (size: string) => void;
  onPickVariant: (product: Product) => void;
}) {
  const chemical = isTileChemical(product.specs);
  const sizes = chemical ? [] : tileSizes(product);
  const canSwitchSize = sizes.length >= 2;
  const selectedSize = String(product.size || product.dimensions || "").trim();
  const name = tileProductName(product.name, selectedSize);
  const variants = (product.variants || []).filter((variant): variant is ProductVariant & { id: string } =>
    Boolean(variant.id && variant.id !== product.id));
  const variantSize = (variant: ProductVariant) => variant.size || variant.dimensions;
  const alternateFinishes = variants.filter(variant => variant.finish && (variant.finish !== product.finish || variantSize(variant) === selectedSize));
  const hasDifferentPackaging = (variant: ProductVariant) => Boolean(
    variant.variant_label && product.variant_label && variant.variant_label !== product.variant_label
    && (variant.specs?.pcs_per_box !== product.specs?.pcs_per_box
      || variant.specs?.sqft_per_box !== product.specs?.sqft_per_box),
  );
  const alternateRates = variants.filter(variant => (variant.size || variant.dimensions) === selectedSize && !variant.finish && !product.finish
    && ((variant.price > 0 && variant.price !== product.price) || hasDifferentPackaging(variant)));
  const chemicalVariants = chemical ? variants : [];
  const chemicalPack = (entry: Product | ProductVariant) => [
    entry.specs?.package_weight_kg ? `${entry.specs.package_weight_kg} kg` : null,
    entry.specs?.packaging_unit,
  ].filter(Boolean).join(" · ");
  const packaging = chemical ? chemicalPack(product) : alternateRates.some(hasDifferentPackaging) ? product.variant_label : null;
  const selectVariant = (variant: ProductVariant & { id: string }) => onPickVariant({
    ...product, ...variant, name: variant.name || product.name, price_unknown: variant.price_unknown,
    hero_image_url: variant.image || null, images: [...(variant.image ? [variant.image] : []), ...(variant.image_candidates || [])], gallery: [],
  });
  return (
    <View style={[styles.card, { width: cardWidth }]}>
      <Pressable onPress={onPress} style={({ pressed }) => [compact && styles.phoneCard, pressed && styles.cardPressed]} testID={`tiles-picker-card-${product.id}`} accessibilityRole="button" accessibilityLabel={`Add ${[name, selectedSize, product.finish, packaging].filter(Boolean).join(" · ")}`}>
        <ProductImage source={productImageList(product)} style={[styles.image, ...(compact ? [styles.phoneImage] : [])]} fallbackLabel={product.sku} disableSkeleton contentFit="contain" />
        <View style={styles.cardBody}>
          <Text style={styles.brand} numberOfLines={1}>{product.brand_name || "Tile"}</Text>
          <Text style={styles.name} numberOfLines={2}>{name}</Text>
          <Text style={styles.meta} numberOfLines={2}>{[selectedSize, product.finish, packaging, product.sku].filter(Boolean).join(" · ")}</Text>
          {canSwitchSize ? (
            <View style={styles.sizePicker} accessibilityLabel={`${sizes.length} sizes available for ${name}`}>
              <Text style={styles.sizeLabel}>{sizes.length} sizes</Text>
              <View style={styles.sizeChoices}>
                {sizes.map((choice) => (
                  <Pressable
                    key={choice}
                    onPress={(event) => { event.stopPropagation(); onPickSize(choice); }}
                    style={({ pressed }) => [styles.sizeChoice, choice === selectedSize && styles.sizeChoiceCurrent, pressed && styles.sizeChoicePressed]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: choice === selectedSize }}
                    accessibilityLabel={`Choose ${choice}${choice === selectedSize ? ", selected" : ""}`}
                    testID={`tiles-picker-size-${product.id}-${choice}`}
                  >
                    <Text numberOfLines={1} style={[styles.sizeChoiceText, choice === selectedSize && styles.sizeChoiceTextCurrent]}>{choice}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}
          {!chemical && alternateRates.filter(variant => !hasDifferentPackaging(variant)).map(variant => (
            <Pressable key={variant.id} accessibilityRole="button" testID={`tiles-picker-rate-${variant.id}`}
              style={styles.sizeChoice} onPress={event => { event.stopPropagation(); selectVariant(variant); }}>
              <Text style={styles.sizeChoiceText}>{variant.sku} · {money(variant.price)} {tilePriceUnit(tileSourcePriceUnit(variant.specs))}</Text>
            </Pressable>
          ))}
          <View style={styles.cardFooter}>
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <Text style={styles.price}>{product.price_unknown ? "Verify supplier rate" : product.price ? money(product.price) : "Price on request"}</Text>
              {!product.price_unknown && tilePriceUnit(tileSourcePriceUnit(product.specs)) ? <Text style={styles.unitBadge}>{tilePriceUnit(tileSourcePriceUnit(product.specs))}</Text> : null}
            </View>
            <View style={styles.add}><Feather name="plus" size={16} color={colors.onBrand} /></View>
          </View>
        </View>
      </Pressable>
      {chemicalVariants.length ? (
        <View style={[styles.sizeChoices, styles.finishChoices]}>
          {chemicalVariants.map(variant => (
            <Pressable key={variant.id} accessibilityRole="button" testID={`tiles-picker-chemical-pack-${variant.id}`}
              style={[styles.sizeChoice, styles.finishChoice]} onPress={() => selectVariant(variant)}>
              <Text style={styles.sizeChoiceText}>{chemicalPack(variant) || variant.sku} · {money(variant.price)}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {!chemical && packaging ? (
        <View style={[styles.sizeChoices, styles.finishChoices]}>
          {alternateRates.filter(hasDifferentPackaging).map(variant => (
            <Pressable key={variant.id} accessibilityRole="button" testID={`tiles-picker-rate-${variant.id}`}
              style={[styles.sizeChoice, styles.finishChoice]} onPress={() => selectVariant(variant)}>
              <Text style={styles.sizeChoiceText}>{variant.variant_label} · {money(variant.price)} {tilePriceUnit(tileSourcePriceUnit(variant.specs))}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {!chemical && alternateFinishes.length ? (
        <View style={[styles.sizeChoices, styles.finishChoices]}>
          {alternateFinishes.map(variant => {
            const isDuplicate = (product.finish === variant.finish && selectedSize === variantSize(variant))
              || alternateFinishes.some(other => other.id !== variant.id && other.finish === variant.finish && variantSize(other) === variantSize(variant));
            const label = [variant.finish, variantSize(variant), isDuplicate ? variant.sku : null].filter(Boolean).join(" · ");
            return (
              <Pressable key={variant.id} accessibilityRole="button" accessibilityLabel={`Add ${name} · ${label}`}
                testID={`tiles-picker-finish-${variant.id}`} style={[styles.sizeChoice, styles.finishChoice]}
                onPress={() => selectVariant(variant)}>
                <Text style={styles.sizeChoiceText}>{label}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.surface },
  header: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingHorizontal: spacing.lg, paddingVertical: spacing.md, backgroundColor: colors.surfaceSecondary, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  close: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceTertiary },
  title: { fontSize: 18, fontWeight: "700", color: colors.onSurface },
  subtitle: { fontSize: 12, color: colors.onSurfaceSecondary, marginTop: 1 },
  searchWrap: { flexDirection: "row", alignItems: "center", gap: spacing.sm, margin: spacing.lg, marginBottom: spacing.sm, paddingHorizontal: spacing.md, minHeight: 48, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceSecondary },
  input: { flex: 1, minWidth: 0, color: colors.onSurface, fontSize: 16, paddingVertical: 8, ...(Platform.OS === "web" ? { outlineStyle: "none" } as any : {}) },
  clearSearch: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  grid: { padding: spacing.lg, paddingTop: spacing.sm, paddingBottom: spacing.xxxl, gap: spacing.md },
  gridRow: { gap: spacing.md },
  card: { minWidth: 0, overflow: "hidden", borderRadius: radius.md, backgroundColor: colors.surfaceSecondary, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  cardPressed: { opacity: 0.82 },
  image: { width: "100%", aspectRatio: TILE_IMAGE_ASPECT_RATIO, borderRadius: 0, backgroundColor: colors.surfaceTertiary },
  phoneCard: { flexDirection: "row", alignItems: "stretch", minHeight: 100 },
  phoneImage: { width: 88, aspectRatio: TILE_IMAGE_ASPECT_RATIO, alignSelf: "center", marginLeft: spacing.sm, borderRadius: radius.sm },
  cardBody: { flex: 1, minWidth: 0, padding: spacing.sm, gap: 3 },
  brand: { fontSize: 12, fontWeight: "600", color: colors.onSurfaceMuted },
  name: { fontSize: 14, lineHeight: 20, fontWeight: "600", color: colors.onSurface },
  meta: { fontSize: 12, color: colors.onSurfaceSecondary },
  sizePicker: { gap: 4, marginTop: 2 },
  sizeLabel: { fontSize: 12, fontWeight: "600", color: colors.onSurfaceMuted },
  sizeChoices: { flexDirection: "row", flexWrap: "wrap", gap: 4 },
  // Size is an independent action inside an otherwise tappable product card,
  // so it receives a full touch target rather than inheriting chip-sized UI.
  sizeChoice: { maxWidth: 104, minHeight: 44, justifyContent: "center", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, borderRadius: radius.pill, paddingHorizontal: 7, paddingVertical: 3, backgroundColor: colors.surface },
  finishChoices: { paddingHorizontal: spacing.sm, paddingBottom: spacing.sm },
  finishChoice: { maxWidth: "100%" },
  catalogFilter: { maxWidth: "100%", paddingHorizontal: spacing.md },
  sizeChoiceCurrent: { backgroundColor: colors.brand, borderColor: colors.brand },
  sizeChoicePressed: { opacity: 0.72 },
  sizeChoiceText: { fontSize: 12, fontWeight: "600", color: colors.onSurfaceSecondary },
  sizeChoiceTextCurrent: { color: colors.onBrand },
  cardFooter: { minHeight: 32, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 4, marginTop: 3 },
  price: { flex: 1, minWidth: 0, fontSize: 12, fontWeight: "700", color: colors.onSurface, fontVariant: ["tabular-nums"] },
  unitBadge: { alignSelf: "flex-start", overflow: "hidden", borderWidth: 1, borderColor: colors.border, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2, fontSize: 11, color: colors.onSurfaceSecondary },
  add: { width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: colors.brand },
  empty: { padding: spacing.xl, color: colors.onSurfaceMuted, fontSize: 14, textAlign: "center" },
  errorNotice: { flexDirection: "row", alignItems: "center", gap: spacing.sm, marginHorizontal: spacing.lg, marginBottom: spacing.md, padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.errorBg },
  errorText: { flex: 1, color: colors.error, fontSize: 13 },
  retryButton: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: spacing.sm },
  retryText: { color: colors.error, fontSize: 13, fontWeight: "700" },
});
