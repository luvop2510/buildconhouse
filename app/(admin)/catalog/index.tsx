import { tilePriceUnit, tileSourcePriceUnit } from "@/src/components/tiles/tileQuantityUnit";
import { isTileChemical } from "@/src/components/catalog/ChemicalFields";
import { tileProductName } from "@/src/components/tiles/tileProductName";
// Catalog — premium family-first browsing.
// -----------------------------------------------------------------------------
// Mobile-first layout with tablet-landscape parallel design:
//   * Compact sticky title bar (never wraps, action icons pinned right)
//   * Search + filter icon in a single row → advanced filters live in a bottom
//     sheet so the wall of chip strips doesn't eat vertical space
//   * A single brand strip surfaced above the fold (biggest signal)
//   * Categories collapse into a horizontal scroll strip with icons
//   * FlashList-backed grid, 2 cols phone → 5 cols desktop
//   * Family cards: 1:1 image, series overline, family name, variant swatches,
//     price range on one line, tap = variant PDP
// -----------------------------------------------------------------------------
import Feather from "@expo/vector-icons/Feather";
import { useRouter } from "expo-router";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, Platform, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text, TextInput } from "@/src/components/AppText";

import { ProductImage } from "@/src/components/ProductImage";
import { CreateCatalogProduct } from "@/src/components/catalog/CreateCatalogProduct";
import { useAuth } from "@/src/state/auth";
import { useActionAccess } from "@/src/hooks/use-permissions";
import { productImageList } from "@/src/components/quotation/helpers/media";
import { BottomSheet } from "@/src/components/BottomSheet";
import { Alert, Chip, EmptyState, IconButton, PriceTag, ScreenTitle, SegmentedControl, Skeleton, Button } from "@/src/components/ui";
import { CATALOG_PAGE_SIZE as PAGE_SIZE, catalogGridRows, catalogPageProgress, catalogItemKey, catalogReferences, fetchCatalogPage, mergeCatalogPage, type CatalogEntry } from "@/src/services/catalogService";
import { api, notifyCatalogueChanged, subscribeCatalogMutations } from "@/src/api/client";
import { toast } from "@/src/components/Toast";
import { useDeletionConfirmation } from "@/src/components/useDeletionConfirmation";
import { useBreakpoint } from "@/src/hooks/use-breakpoint";
import { useFloorAccess } from "@/src/hooks/use-floor-access";
import { TILES_FLOOR_ID } from "@/src/constants/floors";
import { colors, money, PRODUCT_IMAGE_ASPECT_RATIO, radius, spacing, type } from "@/src/theme/tokens";
import { supplierLogoFor } from "@/src/design/BrandLogo";
import { isNearScrollEnd } from "@/src/utils/scrollEnd";
import { Image as ExpoImage } from "expo-image";

type Brand = { id: string; name: string; slug?: string; catalog_authoritative?: boolean; product_count?: number };
type Category = { id: string; name: string; slug?: string };
type DeleteKind = "category" | "brand";
type Family = {
  family_key: string | null; family_name: string; brand_id: string; category_id: string;
  listing_id?: string | null; sample_product_id: string; catalog_entry?: CatalogEntry | null; price_unknown?: boolean;
  subcategory?: string | null; series?: string | null;
  min_price: number; max_price: number; product_count: number;
  sample_image?: string | null; sample_image_quality?: string | null;
  floor_id?: string | null;
  variants: {
    id: string; sku: string; variant_label?: string | null; colour?: string | null;
    finish?: string | null; finish_code?: string | null; size?: string | null; price: number; mrp: number;
    image?: string | null; image_quality?: string | null; specs?: Record<string, any> | null;
  }[];
};
type Product = {
  id: string; name: string; sku: string; brand_id: string; category_id: string;
  listing_id?: string | null; catalog_entry?: CatalogEntry | null; price_unknown?: boolean;
  subcategory?: string | null; series?: string | null;
  size?: string | null; dimensions?: string | null;
  price: number; mrp: number; finish?: string | null; images: string[]; stock: number; specs?: Record<string, any> | null;
  image_quality?: string | null;
  must_buy_concealed?: boolean;
  concealed_sku?: string | null;
  concealed_skus?: string[];
  hero_image_url?: string | null;
  gallery?: { url: string; role?: string; source_type?: string; quality?: string; family_key?: string | null; width?: number | null; height?: number | null; is_primary?: boolean }[] | null;
  family_key?: string | null;
  colour?: string | null;
  floor_id?: string | null;
};

type ViewMode = "families" | "products";

// Category icon mapping — Feather set. Anything not mapped falls back to `package`.
const CATEGORY_ICONS: Record<string, keyof typeof Feather.glyphMap> = {
  bathroom: "droplet",
  kitchen: "coffee",
  faucets: "droplet",
  showers: "cloud-drizzle",
  showering: "cloud-drizzle",
  toilet: "circle",
  toilets: "circle",
  accessories: "grid",
  sanitaryware: "circle",
  tapware: "droplet",
  taps: "droplet",
  mixers: "droplet",
  thermostat: "sliders",
  thermostats: "sliders",
  basins: "circle",
  ceramics: "circle",
  wellness: "cloud-drizzle",
  fittings: "settings",
};
function iconFor(name: string): keyof typeof Feather.glyphMap {
  const key = name.toLowerCase().trim();
  for (const k in CATEGORY_ICONS) if (key.includes(k)) return CATEGORY_ICONS[k];
  return "package";
}

// Map colour/finish label to a swatch background
function swatchColor(colour?: string | null, finish?: string | null): string {
  const label = (colour || finish || "").toLowerCase();
  if (!label) return "#D1D5DB";
  if (label.includes("black")) return "#0F172A";
  if (label.includes("matt white")) return "#F8FAFC";
  if (label.includes("white")) return "#FFFFFF";
  if (label.includes("taupe") || label.includes("beige")) return "#B7A08A";
  if (label.includes("stone") || label.includes("grey") || label.includes("gray")) return "#8A8A8E";
  if (label.includes("chrome") || label.includes("steel") || label.includes("polished")) return "#C0C5CB";
  if (label.includes("brushed") && label.includes("brass")) return "#B08D57";
  if (label.includes("brass") || label.includes("gold")) return "#C6A664";
  if (label.includes("brown") || label.includes("red") || label.includes("rust") || label.includes("terracotta")) return "#7B3F2D";
  if (label.includes("bronze") || label.includes("copper")) return "#8C5E3C";
  if (label.includes("nickel")) return "#7C8791";
  if (label.includes("graphite") || label.includes("anthracite")) return "#3A3A3A";
  return "#D1D5DB";
}

export default function Catalog() {
  const router = useRouter();
  const { productCols, pad, isPhone } = useBreakpoint();
  const { selectedFloorId } = useFloorAccess();
  const { staff } = useAuth();
  const canCreateCatalogProduct = useActionAccess("catalog", "create", !!staff && ["owner", "admin", "manager", "accounts", "purchase"].includes(staff.role));
  const canAddTiles = useActionAccess("catalogue_products_add", "create", false);
  const canCreateProduct = selectedFloorId === TILES_FLOOR_ID ? canCreateCatalogProduct || canAddTiles : selectedFloorId === "first-floor" && canCreateCatalogProduct;
  const canDeleteCategory = useActionAccess("catalog", "delete", !!staff && ["owner", "admin", "manager", "accounts", "purchase"].includes(staff.role)) && ["first-floor", "ground-floor"].includes(selectedFloorId);
  const canDeleteBrand = canDeleteCategory && staff?.role === "owner";
  const deletionScope = useMemo(() => ({ floorId: selectedFloorId, accountId: staff?.id, canDeleteCategory, canDeleteBrand }),
    [selectedFloorId, staff?.id, canDeleteCategory, canDeleteBrand]);
  const currentDeletionScope = useRef(deletionScope);
  currentDeletionScope.current = deletionScope;
  const [deleteManager, setDeleteManager] = useState<{ scope: typeof deletionScope; kind: DeleteKind } | null>(null);
  const [deletionError, setDeletionError] = useState<{ scope: typeof deletionScope; kind: DeleteKind; message: string } | null>(null);
  const [createOpen, setCreateOpen] = useState(false);

  const [brands, setBrands] = useState<Brand[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [subcategories, setSubcategories] = useState<string[]>([]);
  const [seriesList, setSeriesList] = useState<string[]>([]);
  const [brandCounts, setBrandCounts] = useState<Record<string, number>>({});
  const [categoriesForBrand, setCategoriesForBrand] = useState<Category[] | null>(null);
  const [groheCategories, setGroheCategories] = useState<{ brandId: string; categories: Category[] } | null>(null);
  const [hierarchyTree, setHierarchyTree] = useState<any[]>([]);
  const [families, setFamilies] = useState<Family[] | null>(null);
  const [products, setProducts] = useState<Product[] | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const searchRef = useRef<TextInput>(null);
  const categoryScrollRef = useRef<ScrollView>(null);
  const categoryScrollOffset = useRef(0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [hierarchyError, setHierarchyError] = useState<string | null>(null);
  const [referencesLoading, setReferencesLoading] = useState(false);
  const [hierarchyLoading, setHierarchyLoading] = useState(false);
  const [filterRevision, setFilterRevision] = useState(0);
  useEffect(() => subscribeCatalogMutations(floor => {
    if (!floor || floor === selectedFloorId) setFilterRevision(revision => revision + 1);
  }), [selectedFloorId]);

  const [q, setQ] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [cat, setCatValues] = useState<string[]>([]);
  const setCat = (value: string | null) => setCatValues(current => value === null ? [] : current.includes(value) ? current.filter(item => item !== value) : [...current, value]);
  const [brandId, setBrandIdValues] = useState<string[]>([]);
  const setBrandId = (value: string | null) => setBrandIdValues(current => value === null ? [] : current.includes(value) ? current.filter(item => item !== value) : [...current, value]);
  const selectedGroheId = selectedFloorId === "first-floor" && brandId.length === 1
    ? brands.find(brand => brand.id === brandId[0] && brand.name.toLowerCase() === "grohe")?.id : undefined;
  const visibleCategories = selectedGroheId && groheCategories?.brandId === selectedGroheId
    ? groheCategories.categories : categoriesForBrand ?? categories;
  useEffect(() => {
    if (!selectedGroheId) return;
    const controller = new AbortController();
    const refresh = () => {
      void api.get<Category[]>(`/categories?brand_id=${encodeURIComponent(selectedGroheId)}`, {
        floorId: selectedFloorId, cacheMs: 0, signal: controller.signal,
      }).then(items => {
        if (!controller.signal.aborted) setGroheCategories({ brandId: selectedGroheId, categories: items });
      }).catch(() => {});
    };
    refresh();
    if (Platform.OS === "web") window.addEventListener("focus", refresh);
    return () => {
      controller.abort();
      if (Platform.OS === "web") window.removeEventListener("focus", refresh);
    };
  }, [selectedGroheId, selectedFloorId, filterRevision]);
  const [subcat, setSubcatValues] = useState<string[]>([]);
  const setSubcat = (value: string | null) => setSubcatValues(current => value === null ? [] : current.includes(value) ? current.filter(item => item !== value) : [...current, value]);
  const [series, setSeriesValues] = useState<string[]>([]);
  const setSeries = (value: string | null) => setSeriesValues(current => value === null ? [] : current.includes(value) ? current.filter(item => item !== value) : [...current, value]);
  const [finishes, setFinishes] = useState<string[]>([]);
  const [colours, setColours] = useState<string[]>([]);
  const [sizes, setSizes] = useState<string[]>([]);
  const [facets, setFacets] = useState<Record<string, { value: string }[]>>({});
  useEffect(() => {
    if (!selectedFloorId) return;
    let active = true;
    void catalogReferences.facets<Record<string, { value: string }[]>>({ floorId: selectedFloorId }).then(value => { if (active) setFacets(value); }).catch(() => {});
    return () => { active = false; };
  }, [selectedFloorId, filterRevision]);
  const [viewPreference, setMode] = useState<ViewMode>("families");
  const mode: ViewMode = selectedGroheId ? "families" : viewPreference;

  // A Catalog response is scoped by the selected floor. Never issue an
  // unscoped reference request during floor hydration, and reset all derived
  // selections before the next floor's catalog becomes visible.
  useEffect(() => {
    setBrands([]); setCategories([]); setHierarchyTree([]);
    setBrandId(null); setCat(null); setSubcat(null); setSeries(null); setFinishes([]); setColours([]); setSizes([]); setFacets({});
    setCategoriesForBrand(null); setGroheCategories(null); setBrandCounts({});
    setProducts(null); setFamilies(null); setTotal(null); setHasMore(false);
    setReferenceError(null); setHierarchyError(null);
  }, [selectedFloorId]);

  useEffect(() => {
    if (!selectedFloorId) return;
    let active = true;
    setReferencesLoading(true);
    (async () => {
      try {
        const [bs, cs] = await Promise.all([
          catalogReferences.brands<Brand[]>({ floorId: selectedFloorId }),
          catalogReferences.categories<Category[]>(undefined, { floorId: selectedFloorId }),
        ]);
        if (!active) return;
        setBrands(bs); setCategories(cs);
        setReferenceError(null);
      } catch {
        if (!active) return;
        setReferenceError("Catalog brands and categories could not be loaded.");
      } finally {
        if (active) setReferencesLoading(false);
      }
    })();
    return () => { active = false; };
  }, [selectedFloorId, filterRevision]);

  // Hierarchy is invariant across filter changes. Load and parse it once; the
  // filter-derived rail options below are computed from this stable snapshot.
  useEffect(() => {
    if (!selectedFloorId) return;
    let active = true;
    setHierarchyLoading(true);
    (async () => {
      try {
        const res = await catalogReferences.hierarchy<{ tree: any[] }>({ floorId: selectedFloorId });
        if (!active) return;
        setHierarchyTree(res.tree);
        setHierarchyError(null);
      } catch {
        if (!active) return;
        setHierarchyError("Catalog subcategories, series and brand counts could not be loaded.");
      } finally {
        if (active) setHierarchyLoading(false);
      }
    })();
    return () => { active = false; };
  }, [selectedFloorId, filterRevision]);

  // Hierarchy → derive brand counts, brand-scoped categories, subcategory & series options
  useEffect(() => {
    const bc: Record<string, number> = {};
    for (const b of hierarchyTree) bc[b.brand.id] = b.product_count;
    setBrandCounts(bc);

    if (brandId.length) {
      const nodes = hierarchyTree.filter((b) => brandId.includes(b.brand.id));
      setCategoriesForBrand([...new Map(nodes.flatMap(b => b.categories.map((c: any) => c.category)).map((c: Category) => [c.id, c])).values()] as Category[]);
    } else {
      setCategoriesForBrand(null);
    }

    const subs = new Set<string>();
    const ser = new Set<string>();
    for (const b of hierarchyTree) {
      if (brandId.length && !brandId.includes(b.brand.id)) continue;
      for (const c of b.categories) {
        if (cat.length && !cat.includes(c.category.id)) continue;
        for (const s of c.subcategories) {
          subs.add(s.name);
          for (const se of s.series) {
            if (!subcat.length || subcat.includes(s.name)) ser.add(se.name);
          }
        }
      }
    }
    setSubcategories(Array.from(subs).sort());
    setSeriesList(Array.from(ser).sort());
  }, [hierarchyTree, cat, brandId, subcat]);

  const requestIdRef = useRef(0);
  const nextPageOffset = useRef(0);
  const queryScope = JSON.stringify([selectedFloorId, mode, q, searchQuery, cat, brandId, subcat, series, finishes, colours, sizes]);
  const currentQueryScope = useRef(queryScope);
  currentQueryScope.current = queryScope;
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // A filter/search/mode change replaces the current query result with page 1.
  // Subsequent pages are appended exclusively by `loadMore`, never simulated.
  const load = useCallback(async () => {
    if (!mounted.current || queryScope !== currentQueryScope.current || !selectedFloorId || q !== searchQuery) return;
    const requestId = ++requestIdRef.current;
    setLoadError(null);
    nextPageOffset.current = 0;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setProducts(null); setFamilies(null); setTotal(null); setHasMore(false);
    try {
      if (mode === "families") {
        const res = await fetchCatalogPage<Family>({
          mode: "families", q: searchQuery, brandIds: brandId, categoryIds: cat, subcategories: subcat, seriesValues: series, finishes, colours, sizes,
        }, 0, PAGE_SIZE, { floorId: selectedFloorId });
        if (!mounted.current || queryScope !== currentQueryScope.current || requestId !== requestIdRef.current) return;
        const items = res.items || [];
        const progress = catalogPageProgress(0, items.length, res.total);
        nextPageOffset.current = progress.nextSkip;
        setFamilies(items); setTotal(res.total); setHasMore(progress.hasMore);
      } else {
        const res = await fetchCatalogPage<Product>({
          mode: "products", q: searchQuery, brandIds: brandId, categoryIds: cat, subcategories: subcat, seriesValues: series, finishes, colours, sizes, sort: "popular",
        }, 0, PAGE_SIZE, { floorId: selectedFloorId });
        if (!mounted.current || queryScope !== currentQueryScope.current || requestId !== requestIdRef.current) return;
        const items = res.items || [];
        const progress = catalogPageProgress(0, items.length, res.total);
        nextPageOffset.current = progress.nextSkip;
        setProducts(items); setTotal(res.total); setHasMore(progress.hasMore);
      }
      setLoadError(null);
    } catch {
      if (!mounted.current || queryScope !== currentQueryScope.current || requestId !== requestIdRef.current) return;
      if (mode === "families") setFamilies([]); else setProducts([]);
      setTotal(0); setHasMore(false);
      setLoadError("Catalog products could not be loaded. Refresh and sign in again if this persists.");
    }
  }, [q, searchQuery, cat, brandId, subcat, series, finishes, colours, sizes, mode, selectedFloorId, queryScope]);

  useEffect(() => {
    // Only typing waits for a debounce. Startup, floor changes and categorical
    // filters can fetch immediately rather than paying a 250ms delay per page.
    // Invalidate while typing so an older response cannot publish in that wait.
    if (q === searchQuery) return;
    requestIdRef.current += 1;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setHasMore(false);
    const t = setTimeout(() => setSearchQuery(q), q ? 250 : 0);
    return () => clearTimeout(t);
  }, [q, searchQuery]);

  useEffect(() => {
    void load();
    return () => { requestIdRef.current += 1; };
  }, [load, filterRevision]);

  const loadMore = useCallback(async () => {
    if (!mounted.current || queryScope !== currentQueryScope.current || !selectedFloorId || q !== searchQuery || loadingMoreRef.current || total === null || !hasMore) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const requestId = requestIdRef.current;
    const currentLength = nextPageOffset.current;
    try {
      if (mode === "families") {
        const currentFamilies = families || [];
        const res = await fetchCatalogPage<Family>({
          mode: "families", q: searchQuery, brandIds: brandId, categoryIds: cat, subcategories: subcat, seriesValues: series, finishes, colours, sizes,
        }, currentLength, PAGE_SIZE, { floorId: selectedFloorId || undefined });
        if (!mounted.current || queryScope !== currentQueryScope.current || requestId !== requestIdRef.current) return;
        const incoming = res.items || [];
        const merged = mergeCatalogPage(currentFamilies, incoming);
        const progress = catalogPageProgress(currentLength, incoming.length, res.total);
        nextPageOffset.current = progress.nextSkip;
        setFamilies(merged); setTotal(res.total); setHasMore(progress.hasMore);
      } else {
        const currentProducts = products || [];
        const res = await fetchCatalogPage<Product>({
          mode: "products", q: searchQuery, brandIds: brandId, categoryIds: cat, subcategories: subcat, seriesValues: series, finishes, colours, sizes, sort: "popular",
        }, currentLength, PAGE_SIZE, { floorId: selectedFloorId || undefined });
        if (!mounted.current || queryScope !== currentQueryScope.current || requestId !== requestIdRef.current) return;
        const incoming = res.items || [];
        const merged = mergeCatalogPage(currentProducts, incoming);
        const progress = catalogPageProgress(currentLength, incoming.length, res.total);
        nextPageOffset.current = progress.nextSkip;
        setProducts(merged); setTotal(res.total); setHasMore(progress.hasMore);
      }
    } catch {
      // Preserve the loaded page and leave the user able to retry by scrolling.
    } finally {
      if (mounted.current && queryScope === currentQueryScope.current && requestId === requestIdRef.current) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [q, searchQuery, cat, brandId, subcat, series, finishes, colours, sizes, families, hasMore, mode, products, selectedFloorId, total, queryScope]);

  const brandById: Record<string, string> = useMemo(
    () => Object.fromEntries(brands.map((b) => [b.id, b.name])), [brands],
  );
  const activeFilterCount = brandId.length + subcat.length + series.length + finishes.length + colours.length + sizes.length;
  const resetFilters = () => { setBrandId(null); setSubcat(null); setSeries(null); setFinishes([]); setColours([]); setSizes([]); };
  const clearAll = () => { setQ(""); setCat(null); resetFilters(); };
  const hasActiveFilters = Boolean(q) || Boolean(cat.length) || activeFilterCount > 0;
  const filterError = [referenceError, hierarchyError].filter(Boolean).join(" ");
  const filtersLoading = referencesLoading || hierarchyLoading;
  const retryFilters = () => setFilterRevision((revision) => revision + 1);
  const deleteCatalogReference = async (kind: DeleteKind, { id, name }: Category) => {
    if (deletionScope !== currentDeletionScope.current || (kind === "brand" ? !canDeleteBrand : !canDeleteCategory)) return false;
    setDeletionError(null);
    try {
      const encodedId = encodeURIComponent(id);
      const path = kind === "brand" ? `/brands/${encodedId}?confirmation=${encodeURIComponent(name)}` : `/categories/${encodedId}`;
      await api.delete(path, { floorId: deletionScope.floorId });
      if (kind === "brand") notifyCatalogueChanged(deletionScope.floorId);
      if (!mounted.current || deletionScope !== currentDeletionScope.current) return false;
      if (kind === "brand") {
        setBrands(current => current.filter(brand => brand.id !== id));
        setHierarchyTree(current => current.filter(node => node.brand.id !== id));
        setBrandIdValues(current => current.includes(id) ? current.filter(value => value !== id) : current);
        if (brandId.includes(id) && brandId.length === 1) { setSubcat(null); setSeries(null); }
      } else {
        setCategories(current => current.filter(category => category.id !== id));
        setCategoriesForBrand(current => current?.filter(category => category.id !== id) ?? null);
        setGroheCategories(current => current && { ...current, categories: current.categories.filter(category => category.id !== id) });
        setCatValues(current => current.includes(id) ? current.filter(value => value !== id) : current);
      }
      toast.success(`Deleted ${name}`);
      return true;
    } catch (error: any) {
      if (mounted.current && deletionScope === currentDeletionScope.current) {
        setDeletionError({ scope: deletionScope, kind, message: typeof error?.detail === "string" ? error.detail : `Could not delete the ${kind}. Try again.` });
      }
      return false;
    }
  };
  const categoryDeletion = useDeletionConfirmation<Category>(deletionScope, "confirm-delete-category",
    target => deleteCatalogReference("category", target), false,
    deletionError?.scope === deletionScope && deletionError.kind === "category" ? deletionError.message : undefined);
  const brandDeletion = useDeletionConfirmation<Brand>(deletionScope, "confirm-delete-brand",
    target => deleteCatalogReference("brand", target), false,
    deletionError?.scope === deletionScope && deletionError.kind === "brand" ? deletionError.message : undefined);
  const floorName = selectedFloorId === TILES_FLOOR_ID ? "Ground Floor" : "Sanitary Floor";
  const promptDeleteCategory = (category: Category) => {
    setDeletionError(null);
    categoryDeletion.prompt(category, `Delete ${category.name}?`,
      `Remove this category from the ${floorName} catalogue. Move any active products and remove any active subcategories first. Saved records keep their category.`);
  };
  const promptDeleteBrand = (brand: Brand) => {
    setDeletionError(null);
    const count = brand.product_count ?? brandCounts[brand.id];
    const countLabel = count == null ? "" : ` It currently lists ${count.toLocaleString("en-IN")} active ${count === 1 ? "product" : "products"}.`;
    brandDeletion.prompt(brand, `Delete ${brand.name}?`,
      `Remove this brand from the ${floorName} catalogue.${countLabel} Its products are archived. Saved quotations, orders and photos stay in history.`);
  };
  const activeDeleteManager = deleteManager?.scope === deletionScope ? deleteManager.kind : null;

  const countLabel = (count: number) => mode === "families"
    ? count === 1 ? "family" : "families"
    : count === 1 ? "product" : "products";
  const subtitle = loadError ? "Catalog data is unavailable" : total === null
    ? "Loading…"
    : `${total.toLocaleString("en-IN")} ${countLabel(total)}${cat.length ? " · filtered" : ""}`;

  const gridPadding = pad;
  const gap = 14;

  // Header actions
  const HeaderRight = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      {canCreateProduct ? <IconButton icon="plus" onPress={() => setCreateOpen(true)} size={36} tone="surface" accessibilityLabel="Add product" testID="add-catalog-product" /> : null}
      <IconButton
        icon="upload-cloud"
        onPress={() => router.push("/(admin)/catalog/import" as any)}
        size={36}
        tone="surface"
        testID="import-catalog-btn"
        accessibilityLabel="Import catalog"
      />
    </View>
  );

  const gridItems = mode === "families" ? families : products;
  const catalogItems = gridItems || [];
  const showSkeleton = gridItems === null;
  const showEmpty = !showSkeleton && catalogItems.length === 0;

  const openCatalogItem = useCallback((item: Family | Product, viewMode: ViewMode) => {
    const id = viewMode === "families" ? (item as Family).sample_product_id || (item as Family).variants[0]?.id : (item as Product).id;
    router.push(`/(admin)/catalog/${id}${item.listing_id ? `?catalogEntryId=${encodeURIComponent(item.listing_id)}` : ""}` as any);
  }, [router]);
  const renderCatalogItem = useCallback(({ item }: { item: Family | Product }) => (
    <CatalogGridCell item={item} mode={mode} columns={productCols} gap={gap}
      brandName={brandById[item.brand_id] || ""} onOpen={openCatalogItem} />
  ), [brandById, mode, productCols, gap, openCatalogItem]);

  const catalogHeader = (
    <View style={{ paddingTop: spacing.md, paddingBottom: spacing.md, gap: spacing.md }}>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View {...(Platform.OS === "web" ? { dataSet: { fieldShell: "true" } } : {})} style={styles.searchWrap}>
          <Feather name="search" size={16} color={colors.onSurfaceMuted} />
          <TextInput
            ref={searchRef}
            testID="catalog-search"
            accessibilityLabel="Search catalog"
            value={q}
            onChangeText={setQ}
            placeholder="Search products, series, SKU…"
            placeholderTextColor={colors.onSurfaceMuted}
            style={styles.searchInput}
            returnKeyType="search"
          />
          {q ? (
            <Pressable accessibilityRole="button" accessibilityLabel="Clear catalog search"
              onPress={() => { setQ(""); searchRef.current?.focus(); }} style={styles.searchClear}>
              <Feather name="x" size={16} color={colors.onSurfaceMuted} />
            </Pressable>
          ) : null}
        </View>
        <Pressable testID="catalog-filter-btn" accessibilityRole="button" accessibilityLabel="Catalog filters"
          aria-expanded={filtersOpen} accessibilityState={{ expanded: filtersOpen }} onPress={() => setFiltersOpen(true)} style={styles.filterBtn}>
          <Feather name="sliders" size={16} color={colors.onSurface} />
          {activeFilterCount > 0 ? <View style={styles.filterDot}><Text style={styles.filterDotText}>{activeFilterCount}</Text></View> : null}
        </Pressable>
      </View>

      <FilterLoadStatus error={filterError} loading={filtersLoading} onRetry={retryFilters} />
      {canDeleteCategory || canDeleteBrand ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
        {canDeleteCategory ? <Button label="Delete category" icon="trash-2" variant="secondary" testID="open-delete-category"
          onPress={() => setDeleteManager({ scope: deletionScope, kind: "category" })} /> : null}
        {canDeleteBrand ? <Button label="Delete brand" icon="trash-2" variant="secondary" testID="open-delete-brand"
          onPress={() => setDeleteManager({ scope: deletionScope, kind: "brand" })} /> : null}
      </View> : null}

      {!isPhone ? <>
      <View style={styles.horizontalStrip}>
        <ScrollView
          horizontal showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: 8, paddingRight: gridPadding + 28, paddingVertical: 2 }}
          style={{ marginHorizontal: -gridPadding, paddingHorizontal: gridPadding }}
        >
          <BrandPill
            label="All brands"
            count={hierarchyError || hierarchyLoading ? undefined : brands.reduce((sum, b) => sum + (brandCounts[b.id] || 0), 0)}
            active={!brandId.length}
            onPress={() => { setBrandId(null); setCat(null); setSubcat(null); setSeries(null); }}
            testID="brand-pill-all"
          />
          {brands.map((b) => (
            <BrandPill
              key={b.id}
              label={b.name}
              logo={supplierLogoFor(b.name)}
              count={brandCounts[b.id]}
              active={brandId.includes(b.id)}
              onPress={() => { setBrandId(b.id); }}
              testID={`brand-pill-${b.id}`}
            />
          ))}
        </ScrollView>
        <View pointerEvents="none" style={styles.stripOverflowCue}>
          <Feather name="chevron-right" size={16} color={colors.onSurfaceMuted} />
        </View>
      </View>

      <View style={styles.horizontalStrip}>
      <ScrollView
        ref={categoryScrollRef}
        horizontal showsHorizontalScrollIndicator
        onScroll={(event) => { categoryScrollOffset.current = event.nativeEvent.contentOffset.x; }}
        scrollEventThrottle={32}
        contentContainerStyle={{ gap: 8, paddingLeft: 32, paddingRight: gridPadding + 48, paddingVertical: 2 }}
        style={{ marginHorizontal: -gridPadding, paddingHorizontal: gridPadding }}
      >
        <CategoryPill label="All categories" icon="grid" active={!cat.length} onPress={() => { setCat(null); setSubcat(null); setSeries(null); }} testID="cat-all" />
        {visibleCategories.map((c) => <View key={c.id} style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
          <CategoryPill
            label={c.name}
            icon={iconFor(c.name)}
            active={cat.includes(c.id)}
            onPress={() => { setCat(c.id); }}
            testID={`cat-${c.id}`}
          />
          {canDeleteCategory ? <IconButton icon="trash-2" size={36} tone="ghost" accessibilityLabel={`Delete category ${c.name}`} testID={`delete-category-${c.id}`} onPress={() => promptDeleteCategory(c)} /> : null}
        </View>)}
      </ScrollView>
      <Pressable accessibilityRole="button" accessibilityLabel="Scroll categories right"
        testID="category-scroll-right" onPress={() => { categoryScrollOffset.current += 300; categoryScrollRef.current?.scrollTo({ x: categoryScrollOffset.current, animated: true }); }}
        style={styles.categoryScrollRight}>
        <Feather name="chevron-right" size={18} color={colors.onSurface} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Scroll categories left"
        testID="category-scroll-left" onPress={() => { categoryScrollOffset.current = Math.max(0, categoryScrollOffset.current - 300); categoryScrollRef.current?.scrollTo({ x: categoryScrollOffset.current, animated: true }); }}
        style={styles.categoryScrollLeft}>
        <Feather name="chevron-left" size={18} color={colors.onSurface} />
      </Pressable>
      </View>
      </> : hasActiveFilters ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, paddingRight: 8 }}>
          {brandId.length ? <ActiveChip label={brandId.map(id => brandById[id] || "Brand").join(", ")} onClose={() => { setBrandId(null); setCat(null); }} /> : null}
          {cat.length ? <ActiveChip label={cat.map(id => visibleCategories.find(item => item.id === id)?.name || "Category").join(", ")} onClose={() => setCat(null)} /> : null}
          <Pressable accessibilityRole="button" accessibilityLabel="Clear all catalog filters" onPress={clearAll} style={styles.clearAll}><Text style={styles.clearAllText}>Clear</Text></Pressable>
        </ScrollView>
      ) : null}

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <View style={(subcat.length || series.length) ? { flex: 1, flexShrink: 1 } : undefined}>
          {(subcat.length || series.length) ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 6, paddingRight: 8 }}>
              {subcat.length ? <ActiveChip label={subcat.join(", ")} onClose={() => { setSubcat(null); setSeries(null); }} /> : null}
              {series.length ? <ActiveChip label={series.join(", ")} onClose={() => setSeries(null)} /> : null}
              <Pressable accessibilityRole="button" accessibilityLabel="Clear detailed catalog filters" onPress={resetFilters} style={styles.clearAll}><Text style={styles.clearAllText}>Clear</Text></Pressable>
            </ScrollView>
          ) : null}
        </View>
        {!selectedGroheId ? <SegmentedControl<ViewMode>
          testID="mode-toggle"
          size="sm"
          value={mode}
          options={[{ value: "families", label: "Families", icon: "layers" }, { value: "products", label: "Variants", icon: "grid" }]}
          onChange={setMode}
        /> : null}
      </View>
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: colors.surface }}>
      <ScreenTitle title="Catalog" subtitle={subtitle} right={HeaderRight} />
      <FlatList
        key={`catalog-${mode}-${productCols}`}
        data={catalogItems}
        numColumns={productCols}
        keyExtractor={(item: Family | Product) => catalogItemKey(item)}
        renderItem={renderCatalogItem}
        style={{ flex: 1, minHeight: 0 }}
        ListHeaderComponent={catalogHeader}
        ListHeaderComponentStyle={{ paddingHorizontal: gridPadding }}
        columnWrapperStyle={productCols > 1 && catalogItems.length ? { marginHorizontal: gridPadding - gap / 2 } : undefined}
        contentContainerStyle={{ paddingBottom: 32 }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        removeClippedSubviews={Platform.OS !== "web"}
        initialNumToRender={catalogGridRows(productCols, isPhone ? 12 : 24)}
        maxToRenderPerBatch={catalogGridRows(productCols, 12)}
        windowSize={5}
        onEndReached={loadMore}
        onEndReachedThreshold={0.45}
        onScroll={(e) => { if (isNearScrollEnd(e.nativeEvent)) loadMore(); }}
        scrollEventThrottle={50}
        ListEmptyComponent={
          showSkeleton ? (
            <View style={[styles.skeletonGrid, { paddingHorizontal: gridPadding - gap / 2, flexDirection: "row", flexWrap: "wrap" }]}>
              {Array.from({ length: 8 }).map((_, i) => (
                <View key={`sk-${i}`} style={{ width: `${100 / productCols}%`, paddingHorizontal: gap / 2, paddingBottom: gap }}>
                  <SkeletonCard tall={mode === "families"} />
                </View>
              ))}
            </View>
          ) : loadError ? (
            <View style={{ paddingHorizontal: gridPadding }}>
              <EmptyState icon="alert-triangle" title="Couldn't load the catalog" subtitle={loadError} action={<Button label="Try again" variant="secondary" onPress={load} />} />
            </View>
          ) : showEmpty ? (
            <View style={{ paddingHorizontal: gridPadding }}>
              {hasActiveFilters ? (
                <EmptyState icon="package" title="Nothing matches" subtitle="Try clearing filters or adjusting your search." action={<Button label="Reset filters" variant="secondary" onPress={clearAll} />} />
              ) : (
                <EmptyState
                  icon="package"
                  title="No products on this floor yet"
                  subtitle="This floor's catalog is empty — import products to get started."
                  action={<Button label="Import catalog" variant="secondary" onPress={() => router.push("/(admin)/catalog/import" as any)} />}
                />
              )}
            </View>
          ) : null
        }
        ListFooterComponent={
          loadingMore ? (
            <View style={styles.listFooter}><ActivityIndicator size="small" color={colors.brand} /><Text style={type.caption}>Loading more…</Text></View>
          ) : total !== null && catalogItems.length > 0 && !hasMore ? (
            <Text testID="catalog-end-of-list" style={styles.endOfList}>Showing all {catalogItems.length.toLocaleString("en-IN")} {countLabel(catalogItems.length)}</Text>
          ) : null
        }
      />
      <CreateCatalogProduct visible={createOpen} floorId={selectedFloorId} brands={brands} categories={categories}
        onClose={() => setCreateOpen(false)} onCreated={product => {
          resetFilters();
          setBrandIdValues([product.brand_id]);
          setCatValues([product.category_id]);
          setQ(product.sku);
          setSearchQuery(product.sku);
        }} />

      <BottomSheet visible={canDeleteCategory && activeDeleteManager === "category"} onClose={() => setDeleteManager(null)}
        title="Delete category" testID="delete-category-sheet">
        <View style={{ gap: spacing.md }}>
          <FilterLoadStatus error={referenceError ?? ""} loading={referencesLoading} onRetry={retryFilters} />
          {!referencesLoading && !referenceError && !categories.length ? <Text style={type.bodyMuted}>No categories on this floor.</Text> : null}
          {categories.map(category => <View key={category.id} style={{ flexDirection: "row", alignItems: "center", gap: spacing.md }}>
            <Text style={[type.body, { flex: 1 }]}>{category.name}</Text>
            <IconButton icon="trash-2" tone="ghost" accessibilityLabel={`Delete category ${category.name}`}
              testID={`manage-delete-category-${category.id}`} onPress={() => promptDeleteCategory(category)} />
          </View>)}
        </View>
      </BottomSheet>
      {categoryDeletion.dialog}
      <BottomSheet visible={canDeleteBrand && activeDeleteManager === "brand"} onClose={() => setDeleteManager(null)}
        title="Delete brand" testID="delete-brand-sheet">
        <View style={{ gap: spacing.md }}>
          <FilterLoadStatus error={referenceError ?? ""} loading={referencesLoading} onRetry={retryFilters} />
          {!referencesLoading && !referenceError && !brands.length ? <Text style={type.bodyMuted}>No brands on this floor.</Text> : null}
          {brands.map(brand => <View key={brand.id} style={{ flexDirection: "row", alignItems: "center", gap: spacing.md }}>
            <Text style={[type.body, { flex: 1 }]}>{brand.name}</Text>
            <IconButton icon="trash-2" tone="ghost" accessibilityLabel={`Delete brand ${brand.name}`}
              testID={`manage-delete-brand-${brand.id}`} onPress={() => promptDeleteBrand(brand)} />
          </View>)}
        </View>
      </BottomSheet>
      {brandDeletion.dialog}

      <FiltersSheet
        visible={filtersOpen}
        onClose={() => setFiltersOpen(false)}
        filterError={filterError} filtersLoading={filtersLoading} onRetryFilters={retryFilters}
        brands={brands}
        categories={visibleCategories}
        subcategories={subcategories}
        seriesList={seriesList}
        brandId={brandId} setBrandId={setBrandId}
        cat={cat} setCat={setCat}
        subcat={subcat} setSubcat={setSubcat}
        series={series} setSeries={setSeries}
        facets={facets} finishes={finishes} setFinishes={setFinishes} colours={colours} setColours={setColours} sizes={sizes} setSizes={setSizes}
        onReset={resetFilters}
      />
    </View>
  );
}

// Keep loaded card/image trees stable while typing or opening filters.
const CatalogGridCell = memo(function CatalogGridCell({ item, mode, columns, gap, brandName, onOpen }: {
  item: Family | Product; mode: ViewMode; columns: number; gap: number; brandName: string;
  onOpen: (item: Family | Product, mode: ViewMode) => void;
}) {
  const onPress = useCallback(() => onOpen(item, mode), [item, mode, onOpen]);
  return <View style={{ width: `${100 / columns}%`, paddingHorizontal: gap / 2, paddingBottom: gap }}>
    {mode === "families" ? <FamilyCard family={item as Family} brandName={brandName} onPress={onPress} />
      : <ProductCard product={item as Product} brandName={brandName} onPress={onPress} />}
  </View>;
});

// ---------- Brand pill (logo + label + count) ----------
function BrandPill({
  label, logo, count, active, onPress, testID,
}: {
  label: string; logo?: any; count?: number;
  active?: boolean; onPress?: () => void; testID?: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={`${label}${count != null ? `, ${count.toLocaleString("en-IN")} products` : ""}`}
      accessibilityState={{ selected: Boolean(active) }}
      style={{
        flexDirection: "row", alignItems: "center", gap: 8,
        paddingHorizontal: 12, paddingLeft: logo ? 6 : 12, height: 44, borderRadius: 999,
        borderWidth: 1, borderColor: active ? colors.brand : colors.border,
        backgroundColor: active ? colors.brand : colors.surfaceSecondary,
      }}
    >
      {logo ? (
        <View style={styles.brandPillLogoWrap}>
          <ExpoImage source={logo} style={{ width: "100%", height: "100%" }} contentFit="cover" />
        </View>
      ) : null}
      <Text style={{ color: active ? colors.onBrand : colors.onSurface, fontSize: 13, fontWeight: active ? "700" : "500" }}>{label}</Text>
      {count != null ? (
        <Text style={{ color: active ? colors.onBrand : colors.onSurfaceMuted, fontSize: 11, opacity: 0.85 }}>
          {count.toLocaleString("en-IN")}
        </Text>
      ) : null}
    </Pressable>
  );
}

// ---------- Category pill (icon + label) ----------
function CategoryPill({
  label, icon, active, onPress, testID,
}: {
  label: string; icon: keyof typeof Feather.glyphMap;
  active?: boolean; onPress?: () => void; testID?: string;
}) {
  return (
    <Pressable
      onPress={onPress}
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={`Filter by ${label}`}
      accessibilityState={{ selected: Boolean(active) }}
      style={{
        flexDirection: "row", alignItems: "center", gap: 8,
        paddingHorizontal: 14, height: 44, borderRadius: 999,
        borderWidth: 1, borderColor: active ? colors.brand : colors.border,
        backgroundColor: active ? colors.brand : colors.surfaceSecondary,
      }}
    >
      <Feather name={icon} size={14} color={active ? colors.onBrand : colors.onSurfaceSecondary} />
      <Text style={{ color: active ? colors.onBrand : colors.onSurface, fontSize: 13, fontWeight: active ? "700" : "500" }}>{label}</Text>
    </Pressable>
  );
}

function ActiveChip({ label, onClose }: { label: string; onClose: () => void }) {
  return (
    <View style={{
      flexDirection: "row", alignItems: "center", gap: 6,
      paddingLeft: 10, paddingRight: 4, height: 44,
      backgroundColor: colors.brand, borderRadius: 999,
    }}>
      <Text style={{ color: colors.onBrand, fontSize: 11, fontWeight: "700" }} numberOfLines={1}>{label}</Text>
      <Pressable
        onPress={onClose}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={`Remove ${label} filter`}
        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", marginRight: -9 }}
      >
        <Feather name="x" size={12} color={colors.onBrand} />
      </Pressable>
    </View>
  );
}

// ---------- Family card ----------
function FamilyCard({ family: f, brandName, onPress }: { family: Family; brandName: string; onPress: () => void }) {
  const representative = f.variants[0];
  const isTile = f.floor_id === "ground-floor";
  const isGrohe = f.floor_id === "first-floor" && brandName.toLowerCase() === "grohe";
  const finishName = representative?.variant_label || representative?.finish || representative?.colour;
  const name = isTile ? tileProductName(f.family_name, representative?.size) : f.family_name;
  return (
    <Pressable
      testID={`family-${f.listing_id || f.family_key || f.sample_product_id}`}
      accessibilityRole="button"
      accessibilityLabel={`View ${[brandName, name].filter(Boolean).join(" ")}`}
      onPress={onPress}
      style={({ pressed }) => [styles.card, { opacity: pressed ? 0.9 : 1 }]}
    >
      <View style={[styles.imageWrap, f.floor_id === "ground-floor" && styles.imageWrapTile]}>
        <ProductImage
          source={f.sample_image ? [f.sample_image] : []}
          style={StyleSheet.absoluteFill as any}
          contentFit="contain"
          fallbackLabel={f.variants[0]?.sku || ""}
          borderRadius={0}
        />
        <View style={styles.brandOverlay}>
          <Text style={styles.brandOverlayText}>{brandName.toUpperCase()}</Text>
        </View>
        {f.product_count > 1 ? (
          <View style={styles.variantsPill}>
            <Text style={styles.variantsPillText}>{f.product_count} {isGrohe ? "finishes" : "variants"}</Text>
          </View>
        ) : null}
      </View>
      <View style={{ padding: 12, gap: 4 }}>
        <View style={styles.metaSlot}>
          {(f.catalog_entry || f.series || f.subcategory) ? (
            <Text style={styles.overlineSubtle} numberOfLines={1}>{f.catalog_entry ? [f.catalog_entry.serial_number, f.catalog_entry.category_name, f.subcategory].filter((v) => v !== null && v !== undefined && v !== "").join(" · ") : f.series || f.subcategory}</Text>
          ) : null}
        </View>
        <Text numberOfLines={2} style={styles.title}>{name}</Text>
        {(isTile || f.catalog_entry || isGrohe) && representative ? (
          <Text style={type.caption} numberOfLines={2}>
            {[f.catalog_entry?.source_sku || representative.sku, ...(isTileChemical(representative.specs)
              ? [representative.specs?.package_weight_kg ? `${representative.specs.package_weight_kg} kg` : null]
              : [representative.size, isGrohe ? finishName : representative.finish])].filter(Boolean).join(" · ")}
          </Text>
        ) : null}
        {f.variants.length > 0 && f.variants.every(variant => variant.specs?.availability === "Coming Soon")
          ? <Text style={type.caption}>Coming Soon</Text>
          : null}

        {/* swatch row — reserved height always, so family cards with and
            without multiple variants sit at identical row heights (same
            fix pattern as the Quotation Builder's picker grid). */}
        <View style={styles.variantSlot}>
          {f.variants.length > 1 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
              {f.variants.slice(0, 5).map((v) => (
                <View key={v.id} style={styles.swatchRing}>
                  <View style={[styles.swatchDot, { backgroundColor: swatchColor(v.colour, v.finish) }]} />
                </View>
              ))}
              {f.variants.length > 5 ? (
                <View style={styles.swatchRing}>
                  <Text style={{ fontSize: 8, fontWeight: "700", color: colors.onSurfaceMuted }}>+{f.variants.length - 5}</Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        <View style={{ marginTop: 6 }}>
          {f.price_unknown ? <Text style={type.bodyMuted}>Price unavailable</Text> : f.max_price > f.min_price ? (
            <Text style={styles.priceRange} numberOfLines={1}>
              {money(f.min_price)}
              <Text style={styles.priceRangeMuted}> – {money(f.max_price)}</Text>
            </Text>
          ) : (
            <PriceTag price={f.min_price} size="md" />
          )}
          {isTile && tilePriceUnit(tileSourcePriceUnit(representative?.specs)) ? <Text style={{ alignSelf: "flex-start", overflow: "hidden", borderWidth: 1, borderColor: colors.border, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2, fontSize: 11, color: colors.onSurfaceSecondary }}>{tilePriceUnit(tileSourcePriceUnit(representative?.specs))}</Text> : null}
        </View>
      </View>
    </Pressable>
  );
}

// ---------- Product (variant) card ----------
function ProductCard({ product: p, brandName, onPress }: { product: Product; brandName: string; onPress: () => void }) {
  const size = p.floor_id === "ground-floor" ? p.size || p.dimensions : null;
  const chemical = isTileChemical(p.specs);
  const name = tileProductName(p.name, size);
  return (
    <Pressable
      testID={`product-${p.listing_id || p.id}`}
      accessibilityRole="button"
      accessibilityLabel={`View ${[brandName, name, size].filter(Boolean).join(" ")}, ${p.catalog_entry?.source_sku || p.sku}`}
      onPress={onPress}
      style={({ pressed }) => [styles.card, { opacity: pressed ? 0.9 : 1 }]}
    >
      <View style={[styles.imageWrap, p.floor_id === "ground-floor" && styles.imageWrapTile]}>
        <ProductImage
          source={productImageList(p as any)}
          style={StyleSheet.absoluteFill as any}
          contentFit="contain"
          fallbackLabel={p.sku}
          borderRadius={0}
        />
        <View style={styles.brandOverlay}>
          <Text style={styles.brandOverlayText}>{brandName.toUpperCase()}</Text>
        </View>
        {!chemical && !p.price_unknown && p.mrp > p.price ? (
          <View style={styles.discountPill}>
            <Text style={styles.discountPillText}>−{Math.round((1 - p.price / p.mrp) * 100)}%</Text>
          </View>
        ) : null}
      </View>
      <View style={{ padding: 12, gap: 4 }}>
        <View style={styles.metaSlot}>
          {p.catalog_entry || p.series ? <Text style={styles.overlineSubtle} numberOfLines={1}>{p.catalog_entry ? [p.catalog_entry.serial_number, p.catalog_entry.category_name, p.subcategory].filter((v) => v !== null && v !== undefined && v !== "").join(" · ") : p.series}</Text> : null}
        </View>
        <Text numberOfLines={2} style={styles.title}>{name}</Text>
        {size ? <Text style={type.caption} numberOfLines={1}>{[size, p.finish].filter(Boolean).join(" · ")}</Text> : null}
        {chemical && p.specs?.package_weight_kg ? <Text style={type.caption}>{p.specs.package_weight_kg} kg · {p.specs.packaging_unit || "Bag"}</Text> : null}
        <Text style={type.caption} numberOfLines={1}>{p.catalog_entry?.source_sku || p.sku}{!size && p.finish ? ` · ${p.finish}` : ""}</Text>
        {p.specs?.availability === "Coming Soon" ? <Text style={type.caption}>Coming Soon</Text> : null}
        {p.must_buy_concealed && (p.concealed_skus?.length || p.concealed_sku) ? (
          <Text numberOfLines={1} style={{ fontSize: 10, fontWeight: "700", color: "#B45309" }}>
            Must Buy Concealed · {(p.concealed_skus?.length ? p.concealed_skus : [p.concealed_sku]).filter(Boolean).join(", ")}
          </Text>
        ) : null}
        <View style={{ marginTop: 6 }}>
          {p.price_unknown ? <Text style={type.bodyMuted}>Price unavailable</Text> : <PriceTag price={p.price} mrp={chemical ? undefined : p.mrp} size="md" />}
          {p.floor_id === "ground-floor" && tilePriceUnit(tileSourcePriceUnit(p.specs)) ? <Text style={{ alignSelf: "flex-start", overflow: "hidden", borderWidth: 1, borderColor: colors.border, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2, fontSize: 11, color: colors.onSurfaceSecondary }}>{tilePriceUnit(tileSourcePriceUnit(p.specs))}</Text> : null}
        </View>
      </View>
    </Pressable>
  );
}

function SkeletonCard({ tall }: { tall?: boolean }) {
  return (
    <View style={styles.card}>
      <View style={[styles.imageWrap, { height: tall ? 180 : 160 }]}>
        <Skeleton w="100%" h={tall ? 180 : 160} />
      </View>
      <View style={{ padding: 12, gap: 8 }}>
        <Skeleton w="70%" />
        <Skeleton w="40%" />
        <Skeleton w="50%" h={16} />
      </View>
    </View>
  );
}

// ---------- Filters bottom sheet ----------
function FiltersSheet({
  visible, onClose, brands, categories, subcategories, seriesList,
  brandId, setBrandId, cat, setCat, subcat, setSubcat, series, setSeries, onReset,
  filterError, filtersLoading, onRetryFilters, facets, finishes, setFinishes, colours, setColours, sizes, setSizes,
}: {
  visible: boolean; onClose: () => void;
  brands: Brand[]; categories: Category[]; subcategories: string[]; seriesList: string[];
  brandId: string[]; setBrandId: (v: string | null) => void;
  cat: string[]; setCat: (v: string | null) => void;
  subcat: string[]; setSubcat: (v: string | null) => void;
  series: string[]; setSeries: (v: string | null) => void;
  facets: Record<string, { value: string }[]>;
  finishes: string[]; setFinishes: (values: string[]) => void;
  colours: string[]; setColours: (values: string[]) => void;
  sizes: string[]; setSizes: (values: string[]) => void;
  onReset: () => void;
  filterError: string; filtersLoading: boolean; onRetryFilters: () => void;
}) {
  return (
    <BottomSheet
      visible={visible}
      onClose={onClose}
      title="Filters"
      testID="catalog-filters"
      footer={
        <View style={{ flexDirection: "row", gap: 8 }}>
          <View style={{ flex: 1 }}><Button label="Reset" variant="secondary" onPress={() => { onReset(); }} fullWidth /></View>
          <View style={{ flex: 1 }}><Button label="Show results" onPress={onClose} fullWidth /></View>
        </View>
      }
    >
      <View style={{ gap: spacing.xl }}>
        <FilterLoadStatus error={filterError} loading={filtersLoading} onRetry={onRetryFilters} />
        <Text style={type.caption}>Select multiple options in each filter.</Text>
        {([["finishes", "Finish", finishes, setFinishes], ["colours", "Color", colours, setColours], ["sizes", "Size", sizes, setSizes]] as const).map(([field, label, selected, update]) => facets[field]?.length ? <FilterSection key={field} title={label}>
          <Chip label="Any" active={!selected.length} onPress={() => update([])} />
          {facets[field].map(option => <Chip key={option.value} label={option.value} active={selected.includes(option.value)} onPress={() => update(selected.includes(option.value) ? selected.filter(value => value !== option.value) : [...selected, option.value])} />)}
        </FilterSection> : null)}
        <FilterSection title="Brand">
          <Chip label="Any" active={!brandId.length} onPress={() => { setBrandId(null); setCat(null); setSubcat(null); setSeries(null); }} />
          {brands.map((brand) => (
            <Chip key={brand.id} label={brand.name} active={brandId.includes(brand.id)} onPress={() => { setBrandId(brand.id); }} />
          ))}
        </FilterSection>
        <FilterSection title="Category">
          <Chip label="Any" active={!cat.length} onPress={() => { setCat(null); setSubcat(null); setSeries(null); }} />
          {categories.map((category) => (
            <Chip key={category.id} label={category.name} active={cat.includes(category.id)} onPress={() => { setCat(category.id); }} />
          ))}
        </FilterSection>
        {subcategories.length > 0 ? (
          <FilterSection title="Subcategory">
            <Chip label="Any" active={!subcat.length} onPress={() => { setSubcat(null); setSeries(null); }} testID="subcat-all" />
            {subcategories.map((s) => (
              <Chip key={s} label={s} active={subcat.includes(s)} onPress={() => { setSubcat(s); }} />
            ))}
          </FilterSection>
        ) : null}
        {seriesList.length > 0 ? (
          <FilterSection title="Series">
            <Chip label="Any" active={!series.length} onPress={() => setSeries(null)} testID="series-all" />
            {seriesList.map((s) => (
              <Chip key={s} label={s} active={series.includes(s)} onPress={() => setSeries(s)} />
            ))}
          </FilterSection>
        ) : null}
      </View>
    </BottomSheet>
  );
}

function FilterLoadStatus({ error, loading, onRetry }: { error: string; loading: boolean; onRetry: () => void }) {
  if (error) return <View style={{ gap: spacing.sm }}>
    <Alert tone="error" title={error} />
    <Button label="Retry catalog filters" variant="secondary" loading={loading} onPress={onRetry} />
  </View>;
  return loading ? <Text accessibilityLiveRegion="polite" style={type.bodyMuted}>Loading catalog filters…</Text> : null;
}

function FilterSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={{ gap: spacing.sm }}>
      <Text style={type.overline}>{title}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{children}</View>
    </View>
  );
}

const styles = StyleSheet.create({
  skeletonGrid: { flexDirection: "row", flexWrap: "wrap" },
  horizontalStrip: { position: "relative" },
  categoryScrollRight: { position: "absolute", right: 0, top: 0, bottom: 0, width: 32, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceSecondary },
  categoryScrollLeft: { position: "absolute", left: 0, top: 0, bottom: 0, width: 32, alignItems: "center", justifyContent: "center", backgroundColor: colors.surfaceSecondary },
  stripOverflowCue: {
    position: "absolute", top: 0, right: -2, bottom: 0, width: 30,
    alignItems: "flex-end", justifyContent: "center",
    backgroundColor: colors.surface,
  },
  searchWrap: {
    flex: 1, flexDirection: "row", alignItems: "center", gap: 10,
    borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceSecondary,
    paddingHorizontal: 14, borderRadius: radius.md, height: 44,
  },
  searchInput: { flex: 1, minWidth: 0, fontSize: 16, color: colors.onSurface, height: 44 },
  searchClear: { width: 44, height: 44, marginRight: -14, alignItems: "center", justifyContent: "center" },
  filterBtn: {
    width: 44, height: 44, borderRadius: radius.md,
    backgroundColor: colors.surfaceSecondary, borderWidth: 1, borderColor: colors.border,
    alignItems: "center", justifyContent: "center", position: "relative",
  },
  filterDot: {
    position: "absolute", top: 6, right: 6, minWidth: 16, height: 16, borderRadius: 8,
    backgroundColor: colors.brand, alignItems: "center", justifyContent: "center", paddingHorizontal: 3,
  },
  filterDotText: { color: colors.onBrand, fontSize: 9, fontWeight: "800" },
  clearAll: { paddingHorizontal: 10, minWidth: 44, minHeight: 44, borderRadius: 999, alignItems: "center", justifyContent: "center" },
  clearAllText: { fontSize: 11, fontWeight: "600", color: colors.onSurfaceMuted, textDecorationLine: "underline" },
  brandPillLogoWrap: {
    width: 28, height: 28, borderRadius: 14, overflow: "hidden",
    backgroundColor: "#fff", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },

  card: {
    backgroundColor: colors.surfaceSecondary, borderRadius: radius.md, overflow: "hidden",
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },
  imageWrap: {
    width: "100%", aspectRatio: PRODUCT_IMAGE_ASPECT_RATIO, backgroundColor: colors.surfaceTertiary, position: "relative",
  },
  imageWrapTile: {
    aspectRatio: PRODUCT_IMAGE_ASPECT_RATIO,
  },
  brandOverlay: {
    position: "absolute", top: 10, left: 10,
    backgroundColor: "rgba(255,255,255,0.95)", paddingHorizontal: 8, paddingVertical: 3, borderRadius: 4,
  },
  brandOverlayText: { fontSize: 9, fontWeight: "800", color: colors.onSurface, letterSpacing: 0.8 },
  variantsPill: {
    position: "absolute", bottom: 10, right: 10,
    backgroundColor: "rgba(24,24,27,0.88)", paddingHorizontal: 8, paddingVertical: 4, borderRadius: 4,
  },
  variantsPillText: { color: "#fff", fontSize: 10, fontWeight: "700", letterSpacing: 0.4 },
  discountPill: {
    position: "absolute", top: 10, right: 10,
    backgroundColor: colors.brand, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 4,
  },
  discountPillText: { color: colors.onBrand, fontSize: 10, fontWeight: "800" },
  overlineSubtle: { fontSize: 10, fontWeight: "700", letterSpacing: 1.1, color: colors.onSurfaceMuted, textTransform: "uppercase" },
  title: { fontSize: 14, fontWeight: "600", color: colors.onSurface, lineHeight: 18, minHeight: 36 },
  priceRange: { fontSize: 14, fontWeight: "700", color: colors.onSurface, fontVariant: ["tabular-nums"] },
  priceRangeMuted: { fontSize: 12, fontWeight: "500", color: colors.onSurfaceMuted },
  swatchRing: {
    width: 20, height: 20, borderRadius: 10, borderWidth: 1, borderColor: colors.border,
    alignItems: "center", justifyContent: "center", overflow: "hidden",
    backgroundColor: colors.surfaceSecondary,
  },
  swatchDot: { width: 16, height: 16, borderRadius: 8 },
  variantSlot: { minHeight: 24, justifyContent: "center", marginTop: 2 },
  metaSlot: { minHeight: 14, justifyContent: "center" },
  listFooter: { paddingVertical: 20, alignItems: "center", justifyContent: "center", gap: 8 },
  endOfList: { textAlign: "center", paddingVertical: 24, color: colors.onSurfaceMuted, fontSize: 12, fontWeight: "600" },
});
