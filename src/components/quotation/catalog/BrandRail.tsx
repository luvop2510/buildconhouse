// BrandRail — narrow left rail for Quotation Builder V4.
// Accordion: tap a brand to select it AND expand its categories inline
// (nested rows, indented) — no separate "Categories" tab to hunt for.
// Categories are fetched lazily per-brand (cached) via the same /categories
// endpoint the rest of the app already uses, so counts stay authoritative.
// Below the rail: a compact "Recent Quotations" panel. Clicking a quotation
// restores the entire builder session (customer, rooms, items, discounts,
// UI state, filter selection).
// -----------------------------------------------------------------------------
import Feather from "@expo/vector-icons/Feather";
import { Image } from "expo-image";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text, TextInput } from "@/src/components/AppText";

import { catalogReferences, getCatalogCategoryOrder, saveCatalogCategoryOrder, type CatalogCategoryOrder } from "@/src/services/catalogService";
import { storage } from "@/src/utils/storage";
import { toast } from "@/src/components/Toast";
import { colors, radius, spacing } from "@/src/theme/tokens";
import { color as ds } from "@/src/design/tokens";
import { supplierLogoFor } from "@/src/design/BrandLogo";
import { useBuilder } from "../context/BuilderContext";
import { RecentQuotationsPanel } from "../panes/RecentQuotationsPanel";
import type { Category } from "../helpers/types";

export function BrandRail({ collapsed = false, onToggleCollapsed, compact = false }: { collapsed?: boolean; onToggleCollapsed?: () => void; compact?: boolean }) {
  const b = useBuilder();
  const [q, setQ] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const [catCache, setCatCache] = useState<Record<string, Category[]>>({});
  const [catOrder, setCatOrder] = useState<Record<string, string[]>>({});
  const [sharedOrder, setSharedOrder] = useState<Record<string, CatalogCategoryOrder>>({});
  const pendingCategorySort = useRef(new Set<string>());
  const [savingBrand, setSavingBrand] = useState<string | null>(null);
  const [draggingCategory, setDraggingCategory] = useState<string | null>(null);
  const [categoryError, setCategoryError] = useState<string | null>(null);
  const [orderErrors, setOrderErrors] = useState<string[]>([]);
  const categoryGeneration = useRef(0);
  const categoryControllers = useRef<Set<AbortController>>(new Set());
  const [loadingBrandId, setLoadingBrandId] = useState<string | null>(null);
  const fetchedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    let active = true;
    void storage.getItem("forge.quotation.category-order", "").then((raw) => {
      if (!active || !raw) return;
      try { setCatOrder(JSON.parse(raw) as Record<string, string[]>); } catch { /* ignore old preferences */ }
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const controllers = categoryControllers.current;
    categoryGeneration.current += 1;
    for (const controller of controllers) controller.abort();
    controllers.clear();
    fetchedRef.current.clear();
    setCatCache({});
    setSharedOrder({});
    setSavingBrand(null);
    setExpanded(null);
    setLoadingBrandId(null);
    setCategoryError(null);
    setOrderErrors([]);
    return () => {
      categoryGeneration.current += 1;
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, [b.activeFloorId]);

  const usesSharedOrder = useCallback((brandId: string) => b.activeFloorId === "first-floor"
    && b.brands.some(brand => brand.id === brandId && (brand.slug || brand.name).toLowerCase() === "grohe"),
  [b.activeFloorId, b.brands]);

  const reorderCategories = async (brandId: string, sourceId: string, targetId: string, placement: "before" | "after" = "before") => {
    const source = catCache[brandId] || [];
    const shared = usesSharedOrder(brandId);
    const saved = sharedOrder[brandId];
    if (shared && (!saved?.can_reorder || pendingCategorySort.current.has(brandId))) return;
    const current = (shared ? saved.category_ids : catOrder[brandId]) || source.map((category) => category.id);
    const ordered = [...current.filter((id) => source.some((category) => category.id === id)), ...source.map((category) => category.id).filter((id) => !current.includes(id))];
    if (!ordered.includes(sourceId) || !ordered.includes(targetId) || sourceId === targetId) return;
    const next = ordered.filter((id) => id !== sourceId);
    next.splice(next.indexOf(targetId) + (placement === "after" ? 1 : 0), 0, sourceId);
    if (shared) {
      const generation = categoryGeneration.current;
      pendingCategorySort.current.add(brandId);
      setSavingBrand(brandId);
      try {
        const result = await saveCatalogCategoryOrder(b.activeFloorId, brandId, saved.version, next);
        if (generation === categoryGeneration.current) {
          setSharedOrder(old => ({ ...old, [brandId]: { ...saved, version: result.version, category_ids: next } }));
          b.retryCategories();
        }
      } catch {
        if (generation === categoryGeneration.current) {
          toast.error("Could not save the category order. Reopen the brand to refresh it.");
          fetchedRef.current.delete(brandId);
          setSharedOrder(old => ({ ...old, [brandId]: { ...saved, can_reorder: false } }));
          setOrderErrors(current => current.includes(brandId) ? current : [...current, brandId]);
        }
      } finally {
        pendingCategorySort.current.delete(brandId);
        if (generation === categoryGeneration.current) setSavingBrand(null);
      }
      return;
    }
    setCatOrder((old) => {
      const updated = { ...old, [brandId]: next };
      void storage.setItem("forge.quotation.category-order", JSON.stringify(updated));
      return updated;
    });
  };

  const filteredBrands = useMemo(() => {
    const src = b.brands;
    if (!q.trim()) return src;
    const needle = q.trim().toLowerCase();
    return src.filter((br) => (br.name || "").toLowerCase().includes(needle));
  }, [b.brands, q]);

  const ensureCategories = useCallback(async (brandId: string) => {
    if (fetchedRef.current.has(brandId)) return;
    fetchedRef.current.add(brandId);
    setLoadingBrandId(brandId);
    setCategoryError(null);
    const generation = categoryGeneration.current;
    const controller = new AbortController();
    categoryControllers.current.add(controller);
    try {
      const options = { floorId: b.activeFloorId, signal: controller.signal };
      const orderRequest = usesSharedOrder(brandId)
        ? getCatalogCategoryOrder(b.activeFloorId, brandId, controller.signal).catch(() => null) : null;
      const cats = await catalogReferences.categories<Category[]>(brandId, options);
      if (generation !== categoryGeneration.current) return;
      setCatCache(current => ({ ...current, [brandId]: cats }));
      setLoadingBrandId(current => current === brandId ? null : current);
      if (orderRequest) {
        const order = await orderRequest;
        if (generation !== categoryGeneration.current) return;
        if (order) {
          setSharedOrder(current => ({ ...current, [brandId]: order }));
          setOrderErrors(current => current.filter(id => id !== brandId));
        } else {
          fetchedRef.current.delete(brandId);
          setSharedOrder(current => current[brandId] ? { ...current, [brandId]: { ...current[brandId], can_reorder: false } } : current);
          setOrderErrors(current => current.includes(brandId) ? current : [...current, brandId]);
        }
      }
    } catch (error: any) {
      controller.abort();
      if (generation === categoryGeneration.current) {
        fetchedRef.current.delete(brandId); // allow a retry on next tap
        if (error?.name !== "AbortError") setCategoryError(brandId);
      }
    } finally {
      categoryControllers.current.delete(controller);
      if (generation === categoryGeneration.current) setLoadingBrandId((cur) => (cur === brandId ? null : cur));
    }
  }, [b.activeFloorId, usesSharedOrder]);

  const onTapBrand = useCallback((brandId: string) => {
    b.setSelectedBrandId(brandId);
    // On the two-pane tablet layout the grid only exists inside
    // ProductPickerSheet — without this, selecting a brand there was a
    // dead-end tap with no visible effect (grid isn't rendered inline).
    // Harmless to skip on desktop: the inline grid already re-filters itself.
    if (compact) b.setPickerSheetOpen(true);
    setExpanded((cur) => {
      const next = cur === brandId ? null : brandId;
      if (next) ensureCategories(brandId);
      return next;
    });
  }, [b, ensureCategories, compact]);

  const onTapAll = useCallback(() => {
    b.setSelectedBrandId(null);
    if (compact) b.setPickerSheetOpen(true);
    setExpanded(null);
  }, [b, compact]);

  const onTapCategory = useCallback((brandId: string, categoryId: string | null) => {
    if (!b.selectedBrandIds.includes(brandId)) b.setSelectedBrandId(brandId);
    b.setSelectedCategoryId(categoryId);
    if (compact) b.setPickerSheetOpen(true);
  }, [b, compact]);

  return (
    <View style={styles.panel}>
      <View style={[styles.head, collapsed && styles.headCollapsed]}>
        <Pressable
          onPress={onToggleCollapsed}
          style={[styles.collapseBtn, collapsed && { alignSelf: "center" }]}
          hitSlop={8}
          testID="rail-collapse-toggle"
          accessibilityLabel={collapsed ? "Expand brand rail" : "Collapse brand rail"}
        >
          <Feather name={collapsed ? "chevrons-right" : "chevrons-left"} size={14} color={ds.brassDeep} />
          {!collapsed ? <Text style={styles.collapseLabel}>Brands</Text> : null}
        </Pressable>
        {!collapsed ? (
          <View {...(Platform.OS === "web" ? { dataSet: { fieldShell: "true" } } : {})} style={styles.searchWrap}>
            <Feather name="search" size={13} color={colors.onSurfaceMuted} />
            <TextInput
              value={q}
              onChangeText={setQ}
              placeholder="Search brands"
              placeholderTextColor={colors.onSurfaceMuted}
              style={styles.searchInput}
              testID="rail-search"
            />
            {q ? (
              <Pressable hitSlop={6} onPress={() => setQ("")}>
                <Feather name="x" size={12} color={colors.onSurfaceMuted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingVertical: 6, paddingHorizontal: collapsed ? 6 : 8 }}
        showsVerticalScrollIndicator={false}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ selected: !b.selectedBrandId }}
          aria-pressed={!b.selectedBrandId}
          onPress={onTapAll}
          style={[styles.item, collapsed && styles.itemCollapsed, !b.selectedBrandIds.length && styles.itemActive]}
          testID="rail-brand-all"
        >
          <View style={styles.itemIcon}>
            <Feather name="grid" size={13} color={colors.onSurfaceSecondary} />
          </View>
          {!collapsed ? (
            <>
              <Text style={[styles.itemLabel, !b.selectedBrandIds.length && styles.itemLabelActive]} numberOfLines={1}>
                All brands
              </Text>
              <Text style={styles.itemCount}>{b.brands.reduce((s, br) => s + (br.product_count || 0), 0)}</Text>
            </>
          ) : null}
        </Pressable>

        {filteredBrands.map((br) => {
          const on = b.selectedBrandIds.includes(br.id);
          const isOpen = expanded === br.id;
          const shared = usesSharedOrder(br.id);
          const canReorder = (!shared || sharedOrder[br.id]?.can_reorder) && savingBrand !== br.id;
          const categoryIds = (shared ? sharedOrder[br.id]?.category_ids : catOrder[br.id]) ?? [];
          const cats = [...(catCache[br.id] || [])].sort((left, right) => {
            const a = categoryIds.indexOf(left.id), b = categoryIds.indexOf(right.id);
            return (a < 0 ? Number.MAX_SAFE_INTEGER : a) - (b < 0 ? Number.MAX_SAFE_INTEGER : b);
          });
          return (
            <View key={br.id}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                aria-pressed={on}
                onPress={() => onTapBrand(br.id)}
                style={[styles.item, collapsed && styles.itemCollapsed, on && styles.itemActive]}
                testID={`rail-brand-${br.name}`}
              >
                <View style={styles.brandBadge}>
                  {supplierLogoFor(br.name) ? (
                    <Image source={supplierLogoFor(br.name)} style={styles.brandBadgeLogo} contentFit="cover" />
                  ) : (
                    <Text style={styles.brandBadgeText}>{(br.name || "?").slice(0, 2).toUpperCase()}</Text>
                  )}
                </View>
                {!collapsed ? (
                  <>
                    <Text style={[styles.itemLabel, on && styles.itemLabelActive]} numberOfLines={1}>
                      {br.name}
                    </Text>
                    <Text style={styles.itemCount}>{br.product_count || 0}</Text>
                    <Feather
                      name="chevron-right"
                      size={13}
                      color={colors.onSurfaceMuted}
                      style={{ transform: [{ rotate: isOpen ? "90deg" : "0deg" }] }}
                    />
                  </>
                ) : null}
              </Pressable>

              {!collapsed && isOpen ? (
                loadingBrandId === br.id && !catCache[br.id] ? (
                  <View style={{ paddingVertical: 10, alignItems: "center" }}>
                    <ActivityIndicator size="small" color={ds.brass} />
                  </View>
                ) : (
                  <View style={styles.catGroup} testID={`rail-cats-${br.name}`}>
                    {categoryError === br.id ? <Pressable accessibilityRole="button" accessibilityLabel={`Retry ${br.name} categories`} testID={`rail-categories-retry-${br.id}`} onPress={() => ensureCategories(br.id)} style={styles.catItem}><Text style={styles.catLabel}>Could not load categories · Retry</Text></Pressable> : null}
                    {categoryError !== br.id && orderErrors.includes(br.id) ? <Pressable accessibilityRole="button" accessibilityLabel={`Retry ${br.name} category order`} testID={`rail-category-order-retry-${br.id}`} onPress={() => ensureCategories(br.id)} style={styles.catItem}><Text style={styles.catLabel}>Could not load category order · Retry</Text></Pressable> : null}
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: on && !b.selectedCategoryId }}
                      aria-pressed={on && !b.selectedCategoryId}
                      testID={`rail-cat-all-${br.name}`}
                      onPress={() => onTapCategory(br.id, null)}
                      style={[styles.catItem, on && !b.selectedCategoryIds.length && styles.catItemActive]}
                    >
                      <View style={styles.catDot} />
                      <Text style={[styles.catLabel, on && !b.selectedCategoryIds.length && styles.catLabelActive]}>
                        All {br.name}
                      </Text>
                    </Pressable>
                    {cats.map((c, index) => {
                      const catOn = on && b.selectedCategoryIds.includes(c.id);
                      return (
                        <View
                          key={c.id}
                          style={[styles.catItem, catOn && styles.catItemActive]}
                          testID={`rail-cat-${c.name}`}
                          {...(canReorder ? { draggable: true, onDragStart: (event: any) => { event.dataTransfer?.setData("text/plain", c.id); setDraggingCategory(c.id); }, onDragOver: (event: any) => event.preventDefault(), onDrop: (event: any) => { event.preventDefault(); void reorderCategories(br.id, event.dataTransfer?.getData("text/plain") || draggingCategory || "", c.id); setDraggingCategory(null); }, onDragEnd: () => setDraggingCategory(null) } as any : {})}
                        >
                          <Pressable accessibilityRole="button" accessibilityState={{ selected: catOn }} aria-pressed={catOn} testID={`rail-category-select-${c.id}`} accessibilityLabel={`${c.name}, ${c.product_count || 0} products`} onPress={() => onTapCategory(br.id, c.id)} style={styles.catSelect}><View style={[styles.catDot, catOn && { backgroundColor: ds.brass }]} /><Text style={[styles.catLabel, catOn && styles.catLabelActive]} numberOfLines={1}>{c.name}</Text><Text style={styles.catCount}>{c.product_count || 0}</Text></Pressable>
                          {canReorder ? <>
                            <Pressable accessibilityRole="button" accessibilityLabel={`Move ${c.name} to top`} disabled={index === 0} onPress={() => void reorderCategories(br.id, c.id, cats[0].id)} style={styles.catMove}><Feather name="chevrons-up" size={12} color={colors.onSurfaceMuted} /></Pressable>
                            <Pressable accessibilityRole="button" accessibilityLabel={`Move ${c.name} up`} disabled={index === 0} onPress={() => void reorderCategories(br.id, c.id, cats[index - 1].id)} style={styles.catMove}><Feather name="arrow-up" size={12} color={colors.onSurfaceMuted} /></Pressable>
                            <Pressable accessibilityRole="button" accessibilityLabel={`Move ${c.name} down`} disabled={index === cats.length - 1} onPress={() => void reorderCategories(br.id, c.id, cats[index + 1].id, "after")} style={styles.catMove}><Feather name="arrow-down" size={12} color={colors.onSurfaceMuted} /></Pressable>
                          </> : null}
                        </View>
                      );
                    })}
                  </View>
                )
              ) : null}
            </View>
          );
        })}

        {!collapsed ? (
          <>
            {/* Quick action row */}
            <View style={styles.quickActionsWrap}>
              <Text style={styles.groupLabel}>Quick actions</Text>
              <Pressable style={styles.quickAction} onPress={() => b.setCustomProductSheetOpen(true)} testID="rail-custom-product">
                <Feather name="plus" size={14} color={colors.onSurface} />
                <Text style={styles.quickActionLabel}>Custom product</Text>
              </Pressable>
              <Pressable
                style={styles.quickAction}
                onPress={() => {
                  // In the two-pane tablet layout the catalog grid lives inside
                  // ProductPickerSheet (not mounted inline), so the search input
                  // this used to blindly focus doesn't exist until the sheet is
                  // open. Opening it first is a harmless no-op on the three-pane
                  // desktop layout (sheet isn't rendered there, search box is
                  // already inline and gets focused immediately as before).
                  if (compact) b.setPickerSheetOpen(true);
                  setTimeout(() => b.searchRef.current?.focus(), compact ? 50 : 0);
                }}
                testID="rail-focus-search"
              >
                <Feather name="search" size={14} color={colors.onSurface} />
                <Text style={styles.quickActionLabel}>Search catalog</Text>
                <Text style={styles.kbHint}>⌘K</Text>
              </Pressable>
            </View>

            {/* Recent quotations */}
            <RecentQuotationsPanel />
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { flex: 1, backgroundColor: ds.canvas, borderRightWidth: StyleSheet.hairlineWidth, borderColor: ds.line },
  head: { padding: spacing.md, gap: spacing.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: ds.line },
  headCollapsed: { paddingHorizontal: 6, paddingVertical: spacing.md, alignItems: "center" },
  collapseBtn: {
    flexDirection: "row", alignItems: "center", gap: 8, minHeight: 32,
    paddingHorizontal: 8, borderRadius: radius.sm, backgroundColor: ds.brassTint,
    borderWidth: StyleSheet.hairlineWidth, borderColor: ds.brassLine,
  },
  collapseLabel: { fontSize: 11, fontWeight: "700", color: ds.brassDeep, letterSpacing: 0.8, textTransform: "uppercase" },
  searchWrap: {
    flexDirection: "row", alignItems: "center", gap: 6,
    borderRadius: radius.md, backgroundColor: ds.surface, paddingHorizontal: 10,
    borderWidth: StyleSheet.hairlineWidth, borderColor: ds.line,
  },
  searchInput: { flex: 1, fontSize: 13, paddingVertical: 8, color: ds.ink },

  item: {
    flexDirection: "row", alignItems: "center", gap: 10,
    paddingHorizontal: 8, paddingVertical: 8, borderRadius: radius.sm, marginVertical: 1,
    borderLeftWidth: 3, borderLeftColor: "transparent",
  },
  itemCollapsed: { justifyContent: "center", paddingHorizontal: 0, minHeight: 40 },
  itemActive: { backgroundColor: ds.sunken, borderLeftColor: ds.brass },
  itemIcon: {
    width: 22, height: 22, borderRadius: 6, backgroundColor: ds.sunken,
    alignItems: "center", justifyContent: "center",
  },
  brandBadge: {
    width: 22, height: 22, borderRadius: 6, backgroundColor: ds.surface,
    borderWidth: StyleSheet.hairlineWidth, borderColor: ds.line,
    alignItems: "center", justifyContent: "center", overflow: "hidden",
  },
  brandBadgeLogo: { width: "100%", height: "100%" },
  brandBadgeText: { fontSize: 9, fontWeight: "700", color: ds.inkMid, letterSpacing: 0.3 },
  itemLabel: { flex: 1, fontSize: 13, color: ds.inkMid, fontWeight: "500" },
  itemLabelActive: { color: ds.ink, fontWeight: "600" },
  itemCount: { fontSize: 11, color: ds.inkSoft, fontVariant: ["tabular-nums"] },

  // Accordion — nested category rows under an expanded brand.
  catGroup: { marginLeft: 14, marginBottom: 2, borderLeftWidth: 1, borderLeftColor: ds.line, paddingLeft: 8 },
  catItem: {
    flexDirection: "row", alignItems: "center", gap: 8,
    paddingHorizontal: 8, paddingVertical: 6, borderRadius: radius.sm, marginVertical: 1,
  },
  catItemActive: { backgroundColor: ds.sunken },
  catSelect: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 },
  catMove: { width: 20, minHeight: 28, alignItems: "center", justifyContent: "center" },
  catDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: ds.line },
  catLabel: { flex: 1, fontSize: 12, color: ds.inkSoft, fontWeight: "500" },
  catLabelActive: { color: ds.ink, fontWeight: "600" },
  catCount: { fontSize: 10.5, color: ds.inkSoft, fontVariant: ["tabular-nums"] },

  quickActionsWrap: { marginTop: spacing.lg, gap: 4, paddingHorizontal: 4 },
  groupLabel: { fontSize: 10, fontWeight: "600", color: ds.inkSoft, letterSpacing: 1.2, textTransform: "uppercase", paddingHorizontal: 4, marginBottom: 4 },
  quickAction: {
    flexDirection: "row", alignItems: "center", gap: 8,
    paddingHorizontal: 10, paddingVertical: 8, borderRadius: radius.sm,
    backgroundColor: ds.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: ds.line,
  },
  quickActionLabel: { flex: 1, fontSize: 12, color: ds.ink, fontWeight: "500" },
  kbHint: { fontSize: 10, color: ds.inkSoft, fontWeight: "600" },
});
