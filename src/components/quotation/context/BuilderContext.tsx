// BuilderContext
// -----------------------------------------------------------------------------
// The single source of truth for the Quotation Builder. Every mutation flows
// through this provider so undo/redo, autosave, and derived views stay in sync.
//
// Consumers grab whichever slice they need via the exported hooks:
//   * useBuilder()          full API (mutations, sheets, refs)
//   * useBuilderState()     just the undoable state
//   * useBuilderTotals()    memoised totals
//   * useBuilderRows()      flat DnD rows
//   * useHistoryApi()       history-only view
//
// Presentation components remain stateless and pluggable.
// -----------------------------------------------------------------------------
import { randomUUID } from "expo-crypto";
import * as Haptics from "expo-haptics";
import { useFocusEffect } from "expo-router";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, View } from "react-native";
import { TextInput } from "@/src/components/AppText";

import { QuotationPriceReviewSheet, type CatalogPriceReview } from "../QuotationPriceReviewSheet";
import { api, subscribeCatalogMutations } from "@/src/api/client";
import { toast } from "@/src/components/Toast";
import { Button, ErrorState } from "@/src/components/ui";
import { useHistory, useUndoRedoShortcuts } from "@/src/hooks/useHistory";
import { useActionAccess } from "@/src/hooks/use-permissions";
import { useAuth } from "@/src/state/auth";
import { builderDraftEpoch, readBuilderDraft, writeBuilderDraft, removeBuilderDraft } from "../helpers/draftStorage";
import { draftNeedsCopy, type BuilderDraft } from "../helpers/draftRecovery";
import { useFloorAccess } from "@/src/hooks/use-floor-access";
import type { HistoryApi } from "@/src/hooks/useHistory";
import { playAddProductSound } from "@/src/services/soundService";
import { catalogPageProgress, catalogReferences, CATALOG_PAGE_SIZE, clearCatalogCache, fetchCatalogPage, mergeCatalogPage, supportsCatalogOrdering, type CatalogSort } from "@/src/services/catalogService";
import { downloadApiFile } from "@/src/utils/downloadFile";

import { computeTotals, computeLineBreakdown, type LineBreakdown } from "../helpers/pricing";
import { confirmQuotationLineCancellation, QuotationMutations } from "../helpers/autosave";
import { quotationProductImages } from "../helpers/media";
import { quotationLoadMessage, type QuotationCompletion, type QuotationMedia, type QuotationLineMedia } from "../helpers/loadQuotation";
import { moveQuotationLine, reorderQuotationRoom } from "../helpers/reorder";
import { cloneRoomProducts, hasReservedStock, matchesSavedRoomSnapshot, previewQuantityIncrease, quotationRoom, quotationRoomLines, validQuantityIncrease, type SavedRoomSnapshot } from "../helpers/roomProducts";
import { restoreSingleCatalogChoice } from "../helpers/catalogFilters";
import { suggestedProductArea } from "../helpers/areas";
import { godownQuotationPrice } from "../helpers/godown";
import type { GodownLot } from "@/src/api/godownStock";
import { addProductAndConcealedPart, catalogAvailability, mustBuyGroups, syncDefaultIncludedParts, wcCombinations } from "../helpers/concealedParts";
import type { MustBuyGroup } from "../helpers/types";
import {
  Brand, BuilderRow, BuilderState, Category, Customer, DEFAULT_ROOMS, DescSheetState, DiscountSheetState,
  INITIAL_BUILDER_STATE, Line, PickerTab, Product, ProductVariant,
  RecentQuotation, Referrer, RoomDiscount, RoomSheetState, SaveState, SwapSheetState,
} from "../helpers/types";
import { catalogPriceUnknown, catalogProductDetailPath } from "../helpers/catalogSource";


export type BuilderCatalogSort = Exclude<CatalogSort, "source" | "default">;
const BUILDER_CATALOG_SORTS = new Set<unknown>(["popular", "recent", "price_asc", "price_desc", "name", "custom"]);

type CancelledQuotation = SavedRoomSnapshot & { id: string; updated_at: string; items: Line[] };

type CatalogFamily = {
  family_key?: string | null; family_name?: string | null; brand_id: string; category_id: string;
  series?: string | null;
  min_price?: number; max_price?: number; sample_image?: string | null;
  variants: (ProductVariant & { colour?: string | null; variant_label?: string | null })[];
  configuration_options?: Product["configuration_options"];
  listing_id?: string | null; price_unknown?: boolean;
  catalog_entry?: Product["catalog_entry"]; catalog_entries?: Product["catalog_entries"];
};

type QuotationCustomerInput = {
  name: string; phone: string; address: string; requestKey: string;
  source?: { id: string; floor_id: string };
};

// The catalog family endpoint deliberately returns one record per product
// family. Adapt that compact API shape at the boundary so every picker, modal
// and variant chip still works with the existing Product contract.
function familyCardToProduct(family: CatalogFamily): Product | null {
  const variants = family.variants.map((variant) => ({
    ...variant,
    color: variant.color ?? variant.colour ?? null,
  }));
  const representative = variants[0];
  if (!representative?.id || !representative.sku) return null;
  return {
    id: representative.id,
    sku: representative.sku,
    name: family.family_name || representative.sku,
    price: Number(representative.price ?? family.min_price ?? 0),
    mrp: Number(representative.mrp ?? representative.price ?? family.min_price ?? 0),
    catalog_mrp_override: representative.catalog_mrp_override,
    catalog_mrp_only_override: representative.catalog_mrp_only_override,
    category_id: family.category_id,
    brand_id: family.brand_id,
    family_key: family.family_key || null,
    listing_id: representative.listing_id ?? family.listing_id,
    catalog_entry: family.catalog_entry,
    catalog_entries: family.catalog_entries,
    price_unknown: family.price_unknown ?? representative.price_unknown,
    images: [representative.image || family.sample_image, ...(representative.image_candidates ?? [])].filter((image): image is string => !!image),
    finish: representative.finish ?? null,
    finish_code: representative.finish_code ?? null,
    variant_label: representative.variant_label ?? null,
    colour: representative.colour ?? representative.color ?? null,
    size: representative.size ?? null,
    stock: representative.stock ?? 0,
    dimensions: representative.dimensions ?? null,
    dimension_image_urls: representative.dimension_image_urls ?? [],
    seat_cover_image_urls: representative.seat_cover_image_urls ?? [],
    material: representative.material ?? null,
    warranty: representative.warranty ?? null,
    series: representative.series ?? family.series ?? null,
    specs: representative.specs ?? null,
    description: representative.description ?? null,
    concealed_part: representative.concealed_part ?? null,
    concealed_part_options: representative.concealed_part_options,
    must_buy_unresolved: representative.must_buy_unresolved,
    must_buy_skus: representative.must_buy_skus,
    must_buy_groups: representative.must_buy_groups,
    configuration_options: family.configuration_options ?? [],
    variants,
  };
}

export { familyCardToProduct, type CatalogFamily };

type AccessoryChoice = {
  productName: string;
  groups: MustBuyGroup[];
  selected: string[];
  generation: number;
  commit: (productIds: string[]) => void;
};

// -----------------------------------------------------------------------------
// Assistant selection — which line/product is currently focused in the right pane.
// -----------------------------------------------------------------------------
export type AssistantFocus =
  | { kind: "line"; line_id: string }
  | { kind: "product"; product_id: string; product: Product }
  | null;

// -----------------------------------------------------------------------------
// Context shape
// -----------------------------------------------------------------------------
export type BuilderApi = {
  // History
  history: HistoryApi<BuilderState>;
  s: BuilderState;

  // Reference data
  customers: Customer[];
  referrers: Referrer[];
  referrersLoading: boolean;
  referrersError: string | null;
  retryReferrers: () => void;
  categories: Category[];
  categoryById: Record<string, string>;
  referenceLoading: boolean;
  referenceError: string | null;
  retryReferenceData: () => void;

  // Product picker
  q: string;
  setQ: (v: string) => void;
  pickerTab: PickerTab;
  setPickerTab: (t: PickerTab) => void;
  pickerList: Product[];
  products: Product[];
  productTotal: number;
  productLoading: boolean;
  productError: string | null;
  retryProducts: () => void;
  productHasMore: boolean;
  productLoadingMore: boolean;
  loadMoreProducts: () => void;
  recent: Product[];
  frequent: Product[];
  searchRef: React.MutableRefObject<TextInput | null>;

  // V4 rail + explorer state
  activeFloorId: string;
  brands: Brand[];
  categoriesLoading: boolean;
  categoriesError: string | null;
  retryCategories: () => void;
  categoriesForRail: Category[];       // filtered by selectedBrandId if set
  selectedBrandIds: string[];
  selectedCategoryIds: string[];
  selectedSizes: string[];
  setSelectedSizes: (values: string[]) => void;
  selectedBrandId: string | null;
  setSelectedBrandId: (id: string | null) => void;
  selectedCategoryId: string | null;
  setSelectedCategoryId: (id: string | null) => void;
  sortKey: BuilderCatalogSort;
  setSortKey: (k: BuilderCatalogSort | null) => void;
  favouriteIds: string[];
  toggleFavourite: (id: string) => void;

  // V4 header fields
  setProjectName: (v: string) => void;
  setPhone: (v: string) => void;
  setAddress: (v: string) => void;
  setReferenceSource: (v: string) => void;

  // V4 sheets
  productModal: Product | null;
  openProductModal: (p: Product, variant?: ProductVariant) => void;
  initialModalVariant: ProductVariant | null;
  closeProductModal: () => void;
  /** Merge a partial product update (from the shared ProductEditor) into
   * both the open detail modal AND the in-memory picker grid, so an edit
   * saved mid-quotation reflects immediately without refetching the whole
   * product list. The backend is the real source of truth — this is purely
   * a same-tick UI mirror of what it just confirmed saving. */
  patchProduct: (id: string, updates: Record<string, unknown>) => void;
  customProductSheetOpen: boolean;
  setCustomProductSheetOpen: (v: boolean) => void;

  // V4 recent-quotation panel
  recentQuotations: RecentQuotation[];
  refreshRecentQuotations: () => Promise<void>;
  deleteQuotation: (id?: string | null) => Promise<boolean>;
  startNewQuotation: () => void;

  // Derived
  totals: { subtotal: number; discount: number; grand: number };
  usedCategoryIds: string[];
  flatRows: BuilderRow[];
  lineBreakdownById: Record<string, LineBreakdown>;
  wcCombinationsById: ReturnType<typeof wcCombinations<Line>>;
  recoveryDraft: BuilderDraft | null;
  recoveryBusy: boolean;
  recoveryError: string | null;
  recoveryCheckError: string | null;
  retryRecoveryCheck: () => void;
  restoreLocalDraft: () => Promise<void>;
  dismissRecovery: () => void;

  // Autosave
  quotationId: string | null;
  quotationNumber: string | null;
  quotationStatus: string;
  refreshQuotationStatus: () => Promise<void>;
  customerCompleted: boolean;
  customerOutcome: "won" | "lost" | null;
  saveState: SaveState;
  savedAt: Date | null;
  saveLabel: string;
  persist: () => Promise<string | null>;
  finalize: () => Promise<void>;
  workflowBusy: boolean;
  generateOfficialQuotation: (includeDimensions?: boolean) => Promise<void>;
  generateQuotationExcel: () => Promise<void>;
  generateProductPpt: () => Promise<void>;
  placeOrder: () => Promise<void>;

  // Mutations — customers/lines
  setCustomer: (id: string, selected?: Customer) => void;
  createCustomer: (data: QuotationCustomerInput) => Promise<string | null>;
  importCustomerFromGround: (sourceCustomerId: string) => Promise<boolean>;
  customerSwitcherOpen: boolean; setCustomerSwitcherOpen: (v: boolean) => void;
  setReferrer: (type: "architect" | "interior_designer", id: string, name: string) => void;
  clearReferrer: () => void;
  createReferrer: (data: { name: string; phone?: string; address?: string; type: "architect" | "interior_designer"; company?: string }) => Promise<string | null>;
  applyReferrerDetails: (referrer: Referrer) => void;
  referrerSwitcherOpen: boolean; setReferrerSwitcherOpen: (v: boolean) => void;
  addFromProduct: (p: Product, variant?: ProductVariant, quantity?: number, notes?: string, onAccessoryAdded?: () => void) => boolean;
  accessoryChoice: AccessoryChoice | null;
  resolveAccessoryChoice: (productId?: string, step?: number) => void;
  updateLine: (id: string, patch: Partial<Line>, coalesceKey?: string) => void;
  replaceLineProduct: (id: string, product: Product, variant?: ProductVariant) => void;
  removeLine: (id: string) => void;
  /** Cancel a product with an auditable order-line adjustment when saved. */
  cancelLine: (id: string) => Promise<boolean>;
  duplicateLine: (id: string) => void;
  moveLineToNextRoom: (id: string) => void;
  moveLine: (id: string, direction: -1 | 1) => void;
  moveRoom: (room: string, direction: -1 | 1) => void;

  // Rooms
  addRoom: (name: string) => void;
  renameRoom: (from: string, to: string) => void;
  duplicateRoom: (name: string) => void;
  saveRoomProducts: (room: string, action: { increase: number } | { destination: string }) => Promise<string | null>;
  roomProductSaveBusy: boolean;
  deleteRoom: (name: string) => void;
  setActiveRoom: (name: string) => void;
  onRoomDragEnd: (payload: { data: string[] }) => void;
  onLinesDragEnd: (payload: { data: BuilderRow[] }) => void;

  // Discounts / notes
  setProjectDiscount: (n: number) => void;
  setCategoryDiscount: (cid: string, pct: number | null) => void;
  setRoomDiscount: (room: string, cfg: RoomDiscount | null) => void;
  setNotes: (n: string) => void;

  // Swap
  swapItems: Product[];
  swapLoading: boolean;
  openSwap: (l: Line) => Promise<void>;
  commitSwap: (target: Product, variant?: ProductVariant) => void;
  closeSwap: () => void;

  // Sheets — modal state
  discountSheet: DiscountSheetState; setDiscountSheet: (v: DiscountSheetState) => void;
  roomSheet: RoomSheetState; setRoomSheet: (v: RoomSheetState) => void;
  roomInput: string; setRoomInput: (v: string) => void;
  descSheet: DescSheetState; setDescSheet: (v: DescSheetState) => void;
  swapSheet: SwapSheetState;

  // Mobile-only sheets (Full-screen product picker & Assistant sheet)
  pickerSheetOpen: boolean; setPickerSheetOpen: (v: boolean) => void;
  quickAddProduct: Product | null; setQuickAddProduct: (p: Product | null) => void;

  // Inline room rename
  inlineRenameRoom: string | null; setInlineRenameRoom: (v: string | null) => void;
  inlineRenameValue: string; setInlineRenameValue: (v: string) => void;

  // Assistant pane focus (right pane / mobile bottom sheet)
  assistantFocus: AssistantFocus;
  setAssistantFocus: (f: AssistantFocus) => void;
  assistantOpenMobile: boolean;
  setAssistantOpenMobile: (v: boolean) => void;
};

const Ctx = createContext<BuilderApi | null>(null);

export function useBuilder(): BuilderApi {
  const c = useContext(Ctx);
  if (!c) throw new Error("useBuilder must be used inside BuilderProvider");
  return c;
}

// -----------------------------------------------------------------------------
// Provider
// -----------------------------------------------------------------------------
export function BuilderProvider({ onFinalize, onStartNew, onReturnToQuotations, initialProductId, initialCatalogEntryId, initialGodownStockId, initialGodownVariant, initialQuotationId, children }: {
  onFinalize?: (quotationId: string) => void;
  onStartNew?: () => void;
  onReturnToQuotations?: () => void;
  /** Seed the new quotation with this product on mount — used when
   *  navigating here from Catalog's "Add to quotation" CTA (product detail
   *  page / product cards) so that action actually adds the product instead
   *  of just dropping the user on an empty builder. */
  initialProductId?: string | null;
  initialCatalogEntryId?: string | null;
  /** A lot selected on the Godown Stock page. It is claimed on first save. */
  initialGodownStockId?: string | null;
  initialGodownVariant?: string | null;
  /** Restore this existing quotation instead of starting a new document. */
  initialQuotationId?: string | null;
  children: React.ReactNode;
}) {
  const { selectedFloorId, floors } = useFloorAccess();
  const { staff } = useAuth();
  const accountId = staff?.id || "";
  const canCreateQuotation = useActionAccess("quotations", "create");
  const canUpdateQuotation = useActionAccess("quotations", "update");
  // The selected floor is published synchronously by the app shell. The
  // fallback only covers the brief initial storage-read window.
  const activeFloorId = selectedFloorId || floors[0]?.id || "";
  // Reference data — not part of undoable state.
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [productTotal, setProductTotal] = useState(0);
  const [productError, setProductError] = useState<string | null>(null);
  const [productRetry, setProductRetry] = useState(0);
  const retryProducts = useCallback(() => {
    clearCatalogCache();
    setProductRetry(value => value + 1);
  }, []);
  const lastCatalogRefresh = useRef(Date.now());
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    const refreshWhenVisible = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastCatalogRefresh.current < 60_000) return;
      lastCatalogRefresh.current = Date.now();
      retryProducts();
    };
    window.addEventListener("focus", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      window.removeEventListener("focus", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [retryProducts]);
  const [productLoading, setProductLoading] = useState(false);
  const [productHasMore, setProductHasMore] = useState(false);
  const [productLoadingMore, setProductLoadingMore] = useState(false);
  const [recent, setRecent] = useState<Product[]>([]);
  const [frequent, setFrequent] = useState<Product[]>([]);
  const [pickerTab, setPickerTabState] = useState<PickerTab>("search");
  const [q, setQ] = useState("");
  const searchRef = useRef<TextInput | null>(null);

  // V4 rail + explorer
  const [brands, setBrands] = useState<Brand[]>([]);
  const [selectedBrandId, selectBrandId] = useState<string | null>(null);
  const [selectedCategoryId, selectCategoryId] = useState<string | null>(null);
  const selectedBrandIds = useMemo(() => selectedBrandId ? [selectedBrandId] : [], [selectedBrandId]);
  const selectedCategoryIds = useMemo(() => selectedCategoryId ? [selectedCategoryId] : [], [selectedCategoryId]);
  const [selectedSizes, setSelectedSizes] = useState<string[]>([]);
  const [sortOverride, setSortKey] = useState<BuilderCatalogSort | null>(null);
  const hasCatalogOrderScope = supportsCatalogOrdering(activeFloorId);
  const requestedCatalogSort = sortOverride && (sortOverride !== "custom" || hasCatalogOrderScope)
    ? sortOverride : hasCatalogOrderScope ? "default" : "popular";
  const catalogOrderScopeKey = JSON.stringify([activeFloorId, selectedBrandId, selectedCategoryId]);
  const [configuredOrderScope, setConfiguredOrderScope] = useState<string | null>(null);
  const sortKey = requestedCatalogSort === "default"
    ? configuredOrderScope === catalogOrderScopeKey ? "custom" : "popular"
    : requestedCatalogSort;
  const [categoriesForRail, setCategoriesForRail] = useState<Category[]>([]);
  const [categoriesLoading, setCategoriesLoading] = useState(false);
  const [categoriesError, setCategoriesError] = useState<string | null>(null);
  const [categoriesRetry, setCategoriesRetry] = useState(0);
  const retryCategories = useCallback(() => setCategoriesRetry(value => value + 1), []);
  const [favouriteIds, setFavouriteIds] = useState<string[]>([]);
  const [recentQuotations, setRecentQuotations] = useState<RecentQuotation[]>([]);
  const [productModal, setProductModal] = useState<Product | null>(null);
  const [initialModalVariant, setInitialModalVariant] = useState<ProductVariant | null>(null);
  const [customProductSheetOpen, setCustomProductSheetOpen] = useState(false);

  // Undo/redo document state
  const history = useHistory<BuilderState>(INITIAL_BUILDER_STATE, { max: 200, coalesceMs: 800 });
  const s = history.state;
  const stateRef = useRef(s);
  stateRef.current = s;
  const lastSavedStateRef = useRef<BuilderState | null>(null);
  const documentGeneration = useRef(0);
  const pendingAccessoryChoice = useRef<AccessoryChoice | null>(null);
  const [accessoryRequest, setAccessoryRequest] = useState<AccessoryChoice | null>(null);
  const accessoryChoice = accessoryRequest?.generation === documentGeneration.current ? accessoryRequest : null;
  const restoreRequest = useRef(0);
  const recentRequest = useRef(0);
  const draftEpoch = useRef(builderDraftEpoch());
  const [recoveryDraft, setRecoveryDraft] = useState<BuilderDraft | null>(null);
  const [recoveryReady, setRecoveryReady] = useState(false);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [recoveryCheckError, setRecoveryCheckError] = useState<string | null>(null);
  const [recoveryCheckAttempt, setRecoveryCheckAttempt] = useState(0);
  const retryRecoveryCheck = useCallback(() => setRecoveryCheckAttempt(value => value + 1), []);
  const [initialReady, setInitialReady] = useState(!initialQuotationId);
  const allowCreateCopy = useRef(false);
  const [openingError, setOpeningError] = useState<string | null>(null);
  const [openingAttempt, setOpeningAttempt] = useState(0);
  const [lineMedia, setLineMedia] = useState<Map<string, { line: Line; media: QuotationLineMedia }>>(() => new Map());
  const [roomProductSaveBusy, setRoomProductSaveBusy] = useState(false);
  const roomProductSaveRef = useRef(false);
  const roomProductIntent = useRef<{ base: BuilderState; room: string; action: number | string; snapshot: BuilderState } | null>(null);
  useUndoRedoShortcuts(history as any, !roomProductSaveBusy);

  // Autosave metadata (not undoable)
  const [quotationId, setQuotationId] = useState<string | null>(null);
  const [quotationNumber, setQuotationNumber] = useState<string | null>(null);
  const [quotationStatus, setQuotationStatus] = useState("draft");
  const clientDraftId = useRef<string | null>(null);
  if (!clientDraftId.current) clientDraftId.current = randomUUID();
  const [completionSnapshot, setCompletionSnapshot] = useState<{ id: string; customerId: string; floorId: string; completed: boolean } | null>(null);
  const [outcomeSnapshot, setOutcomeSnapshot] = useState<{ id: string; floorId: string; outcome: "won" | "lost" } | null>(null);
  const customerOutcome = outcomeSnapshot?.id === quotationId && outcomeSnapshot?.floorId === activeFloorId ? outcomeSnapshot.outcome : null;
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [workflowBusy, setWorkflowBusy] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistedIdRef = useRef<string | null>(null);
  const serverSavedAtRef = useRef<string | null>(null);
  const [mutations] = useState(() => new QuotationMutations());
  const createdQuotationKeys = useRef(new Map<string, string>());
  const workspace = JSON.stringify([accountId, activeFloorId]);
  const currentWorkspace = useRef(workspace);
  currentWorkspace.current = workspace;
  const quotationMutationKey = useCallback((id = persistedIdRef.current) => {
    const key = JSON.stringify([workspace, id, id ? null : clientDraftId.current]);
    return createdQuotationKeys.current.get(key) ?? key;
  }, [workspace]);

  // Sheets
  const [discountSheet, setDiscountSheet] = useState<DiscountSheetState>(null);
  const [roomSheet, setRoomSheet] = useState<RoomSheetState>(null);
  const [roomInput, setRoomInput] = useState("");
  const [descSheet, setDescSheet] = useState<DescSheetState>(null);
  const [swapSheet, setSwapSheet] = useState<SwapSheetState>(null);
  const [swapItems, setSwapItems] = useState<Product[]>([]);
  const [swapLoading, setSwapLoading] = useState(false);

  // Mobile-only sheets
  const [pickerSheetOpen, setPickerSheetOpen] = useState(false);
  const [quickAddProduct, setQuickAddProduct] = useState<Product | null>(null);

  // Inline room rename
  const [inlineRenameRoom, setInlineRenameRoom] = useState<string | null>(null);
  const [inlineRenameValue, setInlineRenameValue] = useState("");

  // Assistant pane focus
  const [assistantFocus, setAssistantFocus] = useState<AssistantFocus>(null);
  const [assistantOpenMobile, setAssistantOpenMobile] = useState(false);

  // Customer switcher sheet
  const [customerSwitcherOpen, setCustomerSwitcherOpen] = useState(false);

  // Referrer reference data + switcher sheet
  const [referrers, setReferrers] = useState<Referrer[]>([]);
  const [referrersLoading, setReferrersLoading] = useState(false);
  const [referrersError, setReferrersError] = useState<string | null>(null);
  const [referrersRetry, setReferrersRetry] = useState(0);
  const retryReferrers = useCallback(() => setReferrersRetry(value => value + 1), []);
  const referrerCreatePending = useRef(false);
  const [referrerSwitcherOpen, setReferrerSwitcherOpen] = useState(false);
  const [referenceLoading, setReferenceLoading] = useState(true);
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [referenceRetry, setReferenceRetry] = useState(0);
  const retryReferenceData = useCallback(() => setReferenceRetry((value) => value + 1), []);
  useEffect(() => subscribeCatalogMutations(floor => {
    if (!floor || floor === activeFloorId) { retryReferenceData(); retryCategories(); }
  }), [activeFloorId, retryReferenceData, retryCategories]);

// Refresh customers after returning from customer/quotation deletion.
// ---------- Load reference data ----------
  useFocusEffect(useCallback(() => {
    if (!initialReady) return;
    const controller = new AbortController();
    let current = true;
    setReferenceLoading(true);
    setReferenceError(null);
    (async () => {
      try {
        if (!activeFloorId) return;
        const request = { floorId: activeFloorId, signal: controller.signal, cacheMs: 60_000 };
        // These three datasets are needed to render and edit the quotation.
        // Everything else is fetched only when its corresponding panel is used,
        // keeping the first mobile screen from competing with seven requests.
        const [cs, cats, brs] = await Promise.all([
          api.get<Customer[]>("/customers", { ...request, cacheMs: 0 }),
          catalogReferences.categories<Category[]>(null, request),
          catalogReferences.brands<Brand[]>(request),
        ]);
        if (!current) return;
        setCustomers(cs);
        setCategories(cats);
        setBrands(brs);
        setCategoriesForRail(cats);
      } catch (e: any) {
        if (!current) return;
        // In React StrictMode the first mount is intentionally torn down.
        // The API client may briefly deduplicate the replacement mount onto
        // that just-aborted promise; schedule one fresh generation rather
        // than leaving the builder empty.
        if (e?.name === "AbortError") {
          setTimeout(() => { if (current) retryReferenceData(); }, 0);
          return;
        }
        setReferenceError(e?.detail || e?.message || "Could not load quotation data");
        console.warn("Failed to load builder reference data", e);
      } finally {
        if (current) setReferenceLoading(false);
      }
    })();
    // Load favourites from localStorage (web) — safe no-op elsewhere.
    if (Platform.OS === "web" && typeof window !== "undefined") {
      try {
        const raw = window.localStorage.getItem("forge.favourites.v1");
        if (raw) setFavouriteIds(JSON.parse(raw));
      } catch {}
    }
    return () => {
      current = false;
      controller.abort();
    };
    // history is intentionally not a dependency: reference retries must not
    // restart just because the undoable quotation document changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [referenceRetry, activeFloorId, initialReady]));

  // Product shortcuts are useful but non-essential. Fetch them on first use
  // rather than making every builder launch pay for both endpoints.
  useEffect(() => {
    if (!initialReady || pickerTab === "search") return;
    const controller = new AbortController();
    const endpoint = pickerTab === "recent" ? "/products/recent" : "/products/frequent";
    if (!activeFloorId) return;
    api.get<Product[]>(endpoint, { floorId: activeFloorId, signal: controller.signal, cacheMs: 60_000 })
      .then((items) => {
        if (pickerTab === "recent") setRecent(items);
        else setFrequent(items);
      })
      .catch((error: any) => {
        if (error?.name !== "AbortError") console.warn(`Failed to load ${pickerTab} products`, error);
      });
    return () => controller.abort();
  }, [pickerTab, activeFloorId, productRetry, initialReady]);

  // The recent-quotation rail is intentionally deferred until the first frame
  // has painted. It remains available immediately afterwards, without
  // delaying the builder's primary controls on a slow mobile connection.
  useFocusEffect(useCallback(() => {
    if (!initialReady) return;
    const controller = new AbortController();
    setRecentQuotations([]);
    const timer = setTimeout(() => {
      if (!activeFloorId) return;
      const request = ++recentRequest.current;
      api.get<RecentQuotation[]>("/quotations/recent?limit=10", {
        floorId: activeFloorId, signal: controller.signal, cacheMs: 0,
      }).then(items => { if (!controller.signal.aborted && request === recentRequest.current) setRecentQuotations(items); }).catch((error: any) => {
        if (error?.name !== "AbortError") console.warn("Failed to load recent quotations", error);
      });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [activeFloorId, initialReady]));

  // Referrers are only needed when their sheet opens, so defer their list
  // until that user intent instead of including it in builder bootstrap.
  useEffect(() => { setReferrers([]); }, [workspace]);
  useEffect(() => {
    if (!referrerSwitcherOpen) return;
    const controller = new AbortController();
    if (!activeFloorId) return;
    setReferrersLoading(true); setReferrersError(null);
    api.get<Referrer[]>("/referrers?include_counts=true", { floorId: activeFloorId, signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setReferrers(result); })
      .catch((error: any) => {
        if (!controller.signal.aborted) setReferrersError(typeof error?.detail === "string" ? error.detail : "Could not load references. Retry to choose an existing contact.");
      }).finally(() => { if (!controller.signal.aborted) setReferrersLoading(false); });
    return () => controller.abort();
  }, [referrerSwitcherOpen, activeFloorId, referrersRetry, workspace]);

  // A brand is a single navigation scope. Clear its previous category before
  // loading the next one so a category from another supplier cannot hide items.
  useEffect(() => {
    setCategoriesError(null);
    if (!selectedBrandId) { setCategoriesForRail(categories); setCategoriesLoading(false); return; }
    const controller = new AbortController();
    let current = true;
    setCategoriesForRail([]);
    setCategoriesLoading(true);
    void catalogReferences.categories<Category[]>(selectedBrandId,
      { floorId: activeFloorId, signal: controller.signal }).then(group => {
        if (current) {
          setCategoriesForRail(group);
          // Old multi-brand quotations may have saved a category belonging only
          // to another supplier. Never retain an invisible incompatible choice.
          selectCategoryId(selected => group.some(category => category.id === selected) ? selected : null);
        }
      }).catch(error => {
        if (current && error?.name !== "AbortError") setCategoriesError("Could not load categories. Please retry.");
      }).finally(() => { if (current) setCategoriesLoading(false); });
    return () => { current = false; controller.abort(); };
  }, [selectedBrandId, categories, activeFloorId, categoriesRetry]);

  const setSelectedBrandId = useCallback((id: string | null) => {
    selectBrandId(id);
    selectCategoryId(null);
    if (id !== selectedBrandId || selectedCategoryId) setSortKey(null);
    if (categoriesError && id === selectedBrandId) retryCategories();
  }, [categoriesError, selectedBrandId, selectedCategoryId, retryCategories]);
  const setSelectedCategoryId = useCallback((id: string | null) => {
    selectCategoryId(id);
    if (id !== selectedCategoryId) setSortKey(null);
  }, [selectedCategoryId]);
  const setPickerTab = useCallback((tab: PickerTab) => setPickerTabState(tab), []);

  const toggleFavourite = useCallback((id: string) => {
    setFavouriteIds((cur) => {
      const next = cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
      if (Platform.OS === "web" && typeof window !== "undefined") {
        try { window.localStorage.setItem("forge.favourites.v1", JSON.stringify(next)); } catch {}
      }
      return next;
    });
  }, []);

  // ---------- Product explorer fetch (page 1 on filter/search/sort change) ----------
  const productRequestGeneration = useRef(0);
  const nextProductOffset = useRef(0);
  const browsingOrderVersion = useRef<number | undefined>(undefined);
  const productQueryScope = JSON.stringify([activeFloorId, q, selectedBrandIds, selectedCategoryIds, selectedSizes, requestedCatalogSort, productRetry]);
  const currentProductScope = useRef(productQueryScope);
  currentProductScope.current = productQueryScope;
  const productMounted = useRef(true);
  useEffect(() => { productMounted.current = true; return () => { productMounted.current = false; }; }, []);
  const loadMoreController = useRef<AbortController | null>(null);
  const loadingMoreRef = useRef(false);
  useEffect(() => {
    if (!initialReady || !activeFloorId) {
      setProducts([]); setProductTotal(0); setProductHasMore(false);
      return;
    }
    const generation = ++productRequestGeneration.current;
    nextProductOffset.current = 0;
    browsingOrderVersion.current = undefined;
    loadingMoreRef.current = false;
    setProductLoadingMore(false);
    const controller = new AbortController();
    let cancelled = false;
    setProductLoading(true);
    setProductError(null);
    const t = setTimeout(async () => {
      // Safety net — never let the grid spin forever even if something
      // upstream (network, backend) genuinely stalls. 12s is generous.
      const safety = setTimeout(() => { if (!cancelled && productMounted.current && productQueryScope === currentProductScope.current) { setProductLoading(false); setProductError("Product search is taking longer than expected. Please retry."); controller.abort(); } }, 12000);
      try {
        const res = await fetchCatalogPage<CatalogFamily>({
          mode: "families", q, brandIds: selectedBrandIds, categoryIds: selectedCategoryIds, sizes: selectedSizes, sort: requestedCatalogSort,
        }, 0, CATALOG_PAGE_SIZE, { floorId: activeFloorId, signal: controller.signal });
        if (cancelled || !productMounted.current || productQueryScope !== currentProductScope.current || generation !== productRequestGeneration.current) return;
        browsingOrderVersion.current = res.order_version;
        if (requestedCatalogSort === "default") {
          setConfiguredOrderScope(res.order_version ? catalogOrderScopeKey : null);
        }
        const items = (res.items || []).map(familyCardToProduct).filter((item): item is Product => item !== null);
        setProducts(items);
        setProductTotal(res.total || 0);
        const progress = catalogPageProgress(0, (res.items || []).length, res.total || 0);
        nextProductOffset.current = progress.nextSkip;
        setProductHasMore(progress.hasMore);
      } catch (e) {
        if (!cancelled && productMounted.current && productQueryScope === currentProductScope.current && generation === productRequestGeneration.current && (e as any)?.name !== "AbortError") {
          setProductError((e as any)?.detail || "Could not load products. Check your connection and retry.");
          setProducts([]); setProductTotal(0); setProductHasMore(false);
        }
      } finally {
        clearTimeout(safety);
        if (!cancelled && productMounted.current && productQueryScope === currentProductScope.current) setProductLoading(false);
      }
    }, q.trim() ? 300 : 0);
    return () => {
      cancelled = true;
      controller.abort();
      loadMoreController.current?.abort();
      clearTimeout(t);
    };
  }, [q, selectedBrandIds, selectedCategoryIds, selectedSizes, requestedCatalogSort, catalogOrderScopeKey, activeFloorId, productRetry, productQueryScope, initialReady]);

  // ---------- Infinite scroll — fetch the next page and append ----------
  const loadMoreProducts = useCallback(() => {
    if (!productMounted.current || productQueryScope !== currentProductScope.current || loadingMoreRef.current || productLoading || !productHasMore) return;
    loadingMoreRef.current = true;
    setProductLoadingMore(true);
    const skipAt = nextProductOffset.current;
    const generation = productRequestGeneration.current;
    const controller = new AbortController();
    loadMoreController.current?.abort();
    loadMoreController.current = controller;
    (async () => {
      try {
        const res = await fetchCatalogPage<CatalogFamily>({
          mode: "families", q, brandIds: selectedBrandIds, categoryIds: selectedCategoryIds, sizes: selectedSizes, sort: requestedCatalogSort,
        }, skipAt, CATALOG_PAGE_SIZE, { floorId: activeFloorId, signal: controller.signal });
        if (controller.signal.aborted || !productMounted.current || productQueryScope !== currentProductScope.current || generation !== productRequestGeneration.current) return;
        if (browsingOrderVersion.current !== res.order_version) {
          retryProducts();
          return;
        }
        const items = (res.items || []).map(familyCardToProduct).filter((item): item is Product => item !== null);
        setProducts((cur) => mergeCatalogPage(cur, items));
        setProductTotal(res.total || 0);
        const progress = catalogPageProgress(skipAt, (res.items || []).length, res.total || 0);
        nextProductOffset.current = progress.nextSkip;
        setProductHasMore(progress.hasMore);
      } catch (e) {
        if (productMounted.current && productQueryScope === currentProductScope.current && (e as any)?.name !== "AbortError") console.warn("Load more products failed", e);
      } finally {
        if (loadMoreController.current === controller) {
          loadMoreController.current = null;
          loadingMoreRef.current = false;
          if (productMounted.current && productQueryScope === currentProductScope.current) setProductLoadingMore(false);
        }
      }
    })();
  }, [productLoading, productHasMore, q, selectedBrandIds, selectedCategoryIds, selectedSizes, requestedCatalogSort, activeFloorId, productQueryScope, retryProducts]);

  // ---------- Autosave ----------
  const persistSnapshot = useCallback(async (snapshot: BuilderState, roomOperation = false): Promise<string | null> => {
    const generation = documentGeneration.current;
    const mutationKey = quotationMutationKey();
    const run = async (): Promise<string | null> => {
      if (generation !== documentGeneration.current || !snapshot.customerId) return null;
      if (lastSavedStateRef.current === snapshot && persistedIdRef.current) return persistedIdRef.current;
      const payload = {
        customer_id: snapshot.customerId,
        items: snapshot.lines,
        rooms: snapshot.rooms,
        notes: snapshot.notes,
        project_name: snapshot.header.projectName || null,
        phone_snapshot: snapshot.header.phone || null,
        address_snapshot: snapshot.header.address.trim() || null,
        reference_source: snapshot.header.referenceSource || null,
        referrer_type: snapshot.header.referrerType,
        referrer_id: snapshot.header.referrerId,
        ui_state: {
          activeRoom: snapshot.activeRoom,
          collapsedRooms: snapshot.collapsedRooms,
          selectedBrandId, selectedCategoryId, selectedBrandIds, selectedCategoryIds, selectedSizes, sortKey: sortOverride ?? undefined,
        },
        project_discount_pct: snapshot.projectDiscount,
        category_discounts: snapshot.categoryDiscounts,
        room_discounts: snapshot.roomDiscounts,
      };
      const patch = { ...payload, silent: true, collapsed_rooms: Object.keys(snapshot.collapsedRooms).filter((key) => snapshot.collapsedRooms[key]) };
      try {
        setSaveState("saving");
        let persistedId = persistedIdRef.current;
        if (initialQuotationId && !persistedId && !allowCreateCopy.current) throw new Error("Open the saved quotation before editing it.");
        if (!persistedId) {
          if (!canCreateQuotation) throw new Error("You don't have access to create quotations");
          const key = snapshot.lines.some(hasReservedStock) ? null : clientDraftId.current;
          if (key) {
            // Retain the same create identity across a lost response or reload.
            await writeBuilderDraft({ version: 1, accountId, floorId: activeFloorId, at: Date.now(),
              quotationId: null, quotationNumber: null, clientDraftId: key, serverSavedAt: null, state: snapshot }, draftEpoch.current);
            if (generation !== documentGeneration.current) return null;
          }
          const created = await api.post<{ id: string; number: string; status?: string; updated_at?: string;
            create_replayed?: boolean; create_original_updated_at?: string }>("/quotations",
            key ? { ...payload, client_draft_id: key } : payload, { floorId: activeFloorId });
          if (generation !== documentGeneration.current) return null;
          if (created.create_replayed && (!created.create_original_updated_at || created.updated_at !== created.create_original_updated_at || created.status !== "draft")) {
            const recovered: BuilderDraft = { version: 1, accountId, floorId: activeFloorId, at: Date.now(),
              quotationId: created.id, quotationNumber: created.number, serverSavedAt: created.create_original_updated_at || null, state: snapshot };
            await writeBuilderDraft(recovered, draftEpoch.current);
            if (generation !== documentGeneration.current) return null;
            setRecoveryDraft(recovered);
            throw new Error("The saved quotation changed. Review your recovered draft before continuing.");
          }
          serverSavedAtRef.current = created.updated_at || null;
          setQuotationId(created.id);
          setQuotationNumber(created.number);
          setQuotationStatus(created.status || "draft");
          createdQuotationKeys.current.set(JSON.stringify([workspace, created.id, null]), mutationKey);
          persistedIdRef.current = created.id;
          persistedId = created.id;
          if (created.create_replayed && canUpdateQuotation) {
            // A replay can recover an older version of the same local draft.
            const updated = await api.patch<{ updated_at?: string; status?: string }>(`/quotations/${persistedId}`,
              { ...patch, expected_updated_at: serverSavedAtRef.current || undefined }, { floorId: activeFloorId });
            if (generation !== documentGeneration.current) return null;
            serverSavedAtRef.current = updated.updated_at || null;
            if (updated.status) setQuotationStatus(updated.status);
          }
        } else {
          if (!canUpdateQuotation) throw new Error("You don't have access to edit this quotation");
          const expected = serverSavedAtRef.current || undefined;
          let updated: { updated_at?: string; status?: string };
          try {
            updated = await api.patch(`/quotations/${persistedId}`, { ...patch, expected_updated_at: expected }, { floorId: activeFloorId });
          } catch (failure: any) {
            if (!expected || failure?.status !== 409) throw failure;
            // A previous attempt may have committed before its response was
            // interrupted. Recognize an exact saved snapshot before retrying.
            const saved = await api.get<SavedRoomSnapshot>(`/quotations/${persistedId}?view=editor`, { floorId: activeFloorId });
            if (!matchesSavedRoomSnapshot(snapshot, saved)) throw failure;
            updated = saved;
          }
          if (generation !== documentGeneration.current) return null;
          serverSavedAtRef.current = updated.updated_at || null;
          if (updated.status) setQuotationStatus(updated.status);
        }
        lastSavedStateRef.current = snapshot;
        setSaveState(roomOperation || stateRef.current === snapshot ? "saved" : "idle");
        setSavedAt(new Date());
        if (roomOperation || stateRef.current === snapshot) void removeBuilderDraft(accountId, activeFloorId);
        // Create-only staff submit a complete local draft once.
        if (!canUpdateQuotation) onFinalize?.(persistedId);
        return persistedId;
      } catch (e: any) {
        if (generation !== documentGeneration.current) return null;
        setSaveState("error");
        const message = typeof e?.detail === "string" ? e.detail : e instanceof Error ? e.message : "Save failed";
        if (roomOperation) throw new Error(message);
        toast.error(message);
        return null;
      }
    };
    return mutations.save(mutationKey, run);
  }, [initialQuotationId, selectedBrandId, selectedCategoryId, selectedBrandIds, selectedCategoryIds, selectedSizes, sortOverride, activeFloorId, accountId, canCreateQuotation, canUpdateQuotation, onFinalize, mutations, quotationMutationKey, workspace]);

  const persist = useCallback(() => persistSnapshot(s), [persistSnapshot, s]);

  useEffect(() => {
    if (lastSavedStateRef.current === s || roomProductSaveRef.current || mutations.isDeleting(quotationMutationKey())) return;
    setSaveState("idle");
    // Local draft recovery still runs for create-only staff. Defer the one
    // server POST until Finish/Save, because later PATCH needs an Edit grant.
    if (!canUpdateQuotation || !s.customerId || !quotationId && customerSwitcherOpen) return;
    if (s.lines.length === 0 && !quotationId && s.projectDiscount === 0 && Object.keys(s.categoryDiscounts).length === 0 && Object.keys(s.roomDiscounts).length === 0) return;
    const timer = setTimeout(() => { if (!roomProductSaveRef.current) void persist(); }, 900);
    saveTimer.current = timer;
    return () => clearTimeout(timer);
  }, [s, quotationId, persist, canUpdateQuotation, mutations, quotationMutationKey, customerSwitcherOpen]);

  // Recovery is account/floor scoped on web and native, and never replaces
  // a document without an explicit choice. Only unacknowledged edits remain.
  useEffect(() => {
    let current = true;
    setRecoveryReady(false);
    setRecoveryCheckError(null);
    void readBuilderDraft(accountId, activeFloorId).then((draft) => {
      // A saved-document route recovers only its own unacknowledged edits.
      if (current) { setRecoveryDraft(!initialQuotationId || draft?.quotationId === initialQuotationId ? draft : null); setRecoveryReady(true); }
    }).catch(() => {
      if (current) setRecoveryCheckError("Could not verify saved drafts. Check your connection and try again.");
    });
    return () => { current = false; documentGeneration.current += 1; restoreRequest.current += 1; };
  }, [accountId, activeFloorId, initialQuotationId, recoveryCheckAttempt]);

  useEffect(() => {
    if (!recoveryReady || recoveryDraft || !accountId || !activeFloorId || lastSavedStateRef.current === s || mutations.isDeleting(quotationMutationKey())) return;
    if (!s.customerId && !s.lines.length && !s.header.projectName && !s.notes) return;
    // Register each edit immediately so Back/reload cannot cancel a debounce.
    void writeBuilderDraft({ version: 1, accountId, floorId: activeFloorId, at: Date.now(),
      quotationId, quotationNumber, clientDraftId: clientDraftId.current || undefined, serverSavedAt: serverSavedAtRef.current, state: s }, draftEpoch.current);
  }, [s, quotationId, quotationNumber, accountId, activeFloorId, recoveryReady, recoveryDraft, mutations, quotationMutationKey]);

  const dismissRecovery = useCallback(() => {
    setRecoveryError(null);
    setRecoveryDraft(null);
    void removeBuilderDraft(accountId, activeFloorId);
  }, [accountId, activeFloorId]);

  const restoreLocalDraft = useCallback(async () => {
    if (!recoveryDraft || recoveryBusy) return;
    const draft = recoveryDraft;
    if (draft.quotationId && !canUpdateQuotation) { setRecoveryError("You don't have access to edit this saved quotation."); return; }
    if (!draft.quotationId && !canCreateQuotation) { setRecoveryError("You don't have access to create quotations."); return; }
    setRecoveryError(null);
    setRecoveryBusy(true);
    try {
      const fresh = await readBuilderDraft(accountId, activeFloorId);
      if (!fresh) {
        setRecoveryDraft(null);
        setRecoveryReady(true);
        return;
      }
      if (fresh.at !== draft.at || fresh.quotationId !== draft.quotationId) {
        setRecoveryDraft(fresh);
        setRecoveryError("The saved draft changed. Review it and try again.");
        return;
      }
      let copy = false;
      let recoveredStatus = "draft";
      let recoveredOutcome: "won" | "lost" | null = null;
      if (draft.quotationId) {
        try {
          const server = await api.get<{ updated_at?: string; status?: string; customer_outcome?: "won" | "lost" | null }>(`/quotations/${draft.quotationId}?view=editor`, { floorId: activeFloorId });
          copy = draftNeedsCopy(draft, server);
          recoveredOutcome = server.customer_outcome || null;
          recoveredStatus = server.status || "draft";
        } catch (error: any) {
          // An unavailable/deleted source cannot authorize overwriting it.
          // Restore locally as a separate draft, preserving every entered line.
          if (error?.status !== 404) throw error;
          copy = true;
        }
      }
      if (copy && !canCreateQuotation) { setRecoveryError("Recovering this as a new quotation requires Create access."); return; }
      documentGeneration.current += 1;
      restoreRequest.current += 1;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      lastSavedStateRef.current = null;
      persistedIdRef.current = copy ? null : draft.quotationId;
      serverSavedAtRef.current = copy ? null : draft.serverSavedAt;
      setQuotationId(copy ? null : draft.quotationId);
      setQuotationNumber(copy ? null : draft.quotationNumber);
      setQuotationStatus(copy ? "draft" : recoveredStatus);
      allowCreateCopy.current = copy;
      clientDraftId.current = copy || !draft.clientDraftId ? randomUUID() : draft.clientDraftId;
      setOutcomeSnapshot(!copy && draft.quotationId && recoveredOutcome ? { id: draft.quotationId, floorId: activeFloorId, outcome: recoveredOutcome } : null);
      history.reset();
      history.replace(draft.state);
      setSaveState("idle");
      setSavedAt(null);
      setRecoveryDraft(null);
      toast.success(copy ? "Recovered as a new draft; the saved quotation has newer changes" : "Unsaved changes recovered");
    } catch (error: any) {
      const message = typeof error?.detail === "string" ? error.detail : "Could not verify the saved quotation. Retry when connected; your recovery is retained.";
      setRecoveryError(message);
      toast.error(message);
    } finally { setRecoveryBusy(false); }
  }, [recoveryDraft, recoveryBusy, activeFloorId, accountId, history, canCreateQuotation, canUpdateQuotation]);

  // ---------- Restore an existing quotation ----------
  const refreshRecentQuotations = useCallback(async () => {
    const request = ++recentRequest.current;
    try {
      const rq = await api.get<RecentQuotation[]>("/quotations/recent?limit=10", { floorId: activeFloorId });
      if (request === recentRequest.current && currentWorkspace.current === workspace) setRecentQuotations(rq);
    } catch {}
  }, [activeFloorId, workspace]);

  const { reset: resetHistory, replace: replaceHistory } = history;
  const restoreQuotation = useCallback(async (id: string, announce = true, initial = false, confirmed?: CancelledQuotation, signal?: AbortSignal) => {
    if (!canUpdateQuotation) { toast.error("You don't have access to edit saved quotations"); return false; }
    const request = ++restoreRequest.current;
    const current = () => !signal?.aborted && request === restoreRequest.current;
    const path = `/quotations/${encodeURIComponent(id)}`;
    const options = { floorId: activeFloorId, signal };
    try {
      const doc = confirmed ?? await api.get<any>(`${path}?view=editor`, options);
      if (!current()) return false;
      if (doc.id !== id || (confirmed && typeof doc.customer_id !== "string")) throw new Error("Unexpected quotation data.");
      setOutcomeSnapshot(doc.customer_outcome === "won" || doc.customer_outcome === "lost" ? { id: doc.id, floorId: activeFloorId, outcome: doc.customer_outcome } : null);
      documentGeneration.current += 1;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      const collapsed: Record<string, boolean> = {};
      for (const r of doc.collapsed_rooms || []) collapsed[r] = true;
      const ui: any = doc.ui_state || {};
      const rooms: string[] = doc.rooms?.length ? doc.rooms : [DEFAULT_ROOMS[0]];
      const previousLines = new Map(confirmed ? stateRef.current.lines.map(line => [line.id, line]) : []);
      const restored: BuilderState = {
        customerId: doc.customer_id,
        header: {
          projectName: doc.project_name || "",
          phone: doc.phone_snapshot || "",
          address: doc.address_snapshot || "",
          referenceSource: doc.reference_source || "",
          referrerType: doc.referrer_type || null,
          referrerId: doc.referrer_id || null,
          referrerName: doc.referrer_name || "",
        },
        lines: (doc.items || []).map((it: any) => {
          const previous = previousLines.get(it.id);
          const candidates = previous && previous.product_id === it.product_id && previous.sku === it.sku
            ? previous.image_candidates : undefined;
          return {
            ...it,
            image_candidates: it.image_candidates ?? candidates,
            id: it.id, product_id: it.product_id, sku: it.sku, name: it.name,
            image: it.image, category_id: it.category_id, room: it.room, area: it.area ?? null,
            qty: it.qty, unit_price: it.unit_price, mrp: it.mrp ?? null,
            discount_pct: it.discount_pct ?? null,
            description: it.description, notes: it.notes,
            finish: it.finish ?? null, family_key: it.family_key ?? null,
            included_for_line_id: it.included_for_line_id ?? null,
            included_qty_per_parent: it.included_qty_per_parent ?? null,
            included_part_role: it.included_part_role ?? null,
            availability: it.availability ?? null,
            // Preserve immutable godown allocation provenance when reopening a
            // confirmed quotation. Omitting these fields would make a later
            // unrelated edit look like a stock-source swap to the backend.
            godown_stock_id: it.godown_stock_id ?? null,
            godown_allocation_id: it.godown_allocation_id ?? null,
            godown_source_customer_name: it.godown_source_customer_name ?? null,
            godown_source_purchased_at: it.godown_source_purchased_at ?? null,
            godown_transferred_at: it.godown_transferred_at ?? null,
            godown_allocated_at: it.godown_allocated_at ?? null,
          };
        }),
        rooms,
        collapsedRooms: collapsed,
        activeRoom: rooms.includes(ui.activeRoom) ? ui.activeRoom : rooms[0],
        notes: doc.notes || "",
        projectDiscount: doc.project_discount_pct || 0,
        categoryDiscounts: doc.category_discounts || {},
        roomDiscounts: doc.room_discounts || {},
      };
      lastSavedStateRef.current = restored;
      serverSavedAtRef.current = doc.updated_at || null;
      resetHistory();
      replaceHistory(restored);
      setQuotationId(doc.id);
      persistedIdRef.current = doc.id;
      setQuotationNumber(doc.number);
      setQuotationStatus(doc.status || "draft");
      if (initial) setInitialReady(true);
      if (!confirmed) {
        setCompletionSnapshot(null);
        setLineMedia(new Map());
      }
      void api.get<QuotationCompletion>(`${path}/completion`, options).then(result => {
        if (current()) setCompletionSnapshot({ id, customerId: doc.customer_id, floorId: activeFloorId, completed: result.purchase_completion_status === "completed" });
      }).catch(() => {});
      if (restored.lines.length) {
        void api.get<QuotationMedia>(`${path}/media`, options).then(result => {
          if (!current() || result.updated_at !== doc.updated_at) return;
          const mediaById = new Map(result.items.map(item => [item.id, item]));
          const images = new Map<string, { line: Line; media: QuotationLineMedia }>();
          for (const line of restored.lines) {
            const media = mediaById.get(line.id);
            if (media) images.set(line.id, { line, media });
          }
          setLineMedia(images);
        }).catch(() => {});
      }
      setSaveState("saved");
      setSavedAt(new Date(doc.updated_at || Date.now()));
      // Restore UI filter state too
      selectBrandId(restoreSingleCatalogChoice(ui.selectedBrandIds, ui.selectedBrandId));
      selectCategoryId(restoreSingleCatalogChoice(ui.selectedCategoryIds, ui.selectedCategoryId));
      setSelectedSizes(Array.isArray(ui.selectedSizes) ? ui.selectedSizes : []);
      setSortKey(BUILDER_CATALOG_SORTS.has(ui.sortKey) ? ui.sortKey : null);
      if (announce) toast.success(`Restored ${doc.number}`);
      return true;
    } catch (e: any) {
      if (!current()) return false;
      const message = quotationLoadMessage(e);
      if (initial) setOpeningError(message);
      else toast.error(message);
      return false;
    }
  }, [resetHistory, replaceHistory, activeFloorId, canUpdateQuotation]);

  // Customer and quotation detail pages enter this route with an explicit
  // quotation id. Reuse the builder's normal restore path so edits, swaps,
  // additions and removals all use the same autosave/PATCH contract.
  useEffect(() => {
    if (!initialQuotationId || !activeFloorId) return;
    const controller = new AbortController();
    void restoreQuotation(initialQuotationId, false, true, undefined, controller.signal);
    return () => controller.abort();
  }, [initialQuotationId, activeFloorId, restoreQuotation, openingAttempt]);

  const refreshQuotationStatus = useCallback(async () => {
    if (!quotationId) return;
    const generation = documentGeneration.current;
    try {
      const saved = await api.get<{ status?: string; updated_at?: string }>(`/quotations/${quotationId}?view=editor`, { floorId: activeFloorId });
      if (generation !== documentGeneration.current || quotationId !== persistedIdRef.current) return;
      if (saved.status) setQuotationStatus(saved.status);
    } catch {
      // Delivery is already recorded. A later refresh or save updates the badge.
    }
  }, [quotationId, activeFloorId]);

  const deleteQuotation = useCallback(async (id = quotationId) => {
    if (!id) return false;
    if (id === persistedIdRef.current && saveTimer.current) clearTimeout(saveTimer.current);
    return mutations.remove(quotationMutationKey(id), async () => {
      if (currentWorkspace.current !== workspace) return false;
      try {
        await api.delete(`/quotations/${encodeURIComponent(id)}`, { floorId: activeFloorId });
        if (currentWorkspace.current !== workspace) return true;
        recentRequest.current += 1;
        setRecentQuotations((current) => current.filter((q) => q.id !== id));
        if (id === persistedIdRef.current) {
          documentGeneration.current += 1;
          restoreRequest.current += 1;
          lastSavedStateRef.current = INITIAL_BUILDER_STATE;
          serverSavedAtRef.current = null;
          void removeBuilderDraft(accountId, activeFloorId);
          history.reset();
          setQuotationId(null);
          persistedIdRef.current = null;
          setQuotationNumber(null);
          setQuotationStatus("draft");
          clientDraftId.current = randomUUID();
          setSaveState("idle");
          setSavedAt(null);
        }
        toast.success("Quotation deleted");
        return true;
      } catch (e: any) {
        if (currentWorkspace.current === workspace) toast.error(e?.detail || "Could not delete quotation");
        return false;
      }
    });
  }, [history, quotationId, activeFloorId, accountId, mutations, quotationMutationKey, workspace]);

  const startNewQuotation = useCallback(() => {
    if (!canCreateQuotation) { toast.error("You don't have access to create quotations"); return; }
    if (initialQuotationId && onStartNew) {
      onStartNew();
      return;
    }
    documentGeneration.current += 1;
    restoreRequest.current += 1;
    lastSavedStateRef.current = INITIAL_BUILDER_STATE;
    serverSavedAtRef.current = null;
    void removeBuilderDraft(accountId, activeFloorId);
    history.reset();
    setQuotationId(null);
    persistedIdRef.current = null;
    setQuotationNumber(null);
    setQuotationStatus("draft");
    clientDraftId.current = randomUUID();
    setSaveState("idle");
    setSavedAt(null);
    selectBrandId(null); selectCategoryId(null); setSelectedSizes([]);
    setQ("");
  }, [history, accountId, activeFloorId, canCreateQuotation, initialQuotationId, onStartNew]);

  // Product modal helpers
  const openProductModal = useCallback((p: Product, variant?: ProductVariant) => {
    setInitialModalVariant(variant ?? null);
    setProductModal(p);
  }, []);
  const closeProductModal = useCallback(() => {
    setInitialModalVariant(null);
    setProductModal(null);
  }, []);
  const patchProduct = useCallback((id: string, updates: Record<string, unknown>) => {
    const patch = (product: Product): Product => ({
      ...(product.id === id ? { ...product, ...updates } : product),
      variants: product.id === id && Array.isArray(updates.variants) ? updates.variants
        : product.variants?.map((variant) => variant.id === id ? { ...variant, ...updates } : variant),
      family_variants: product.id === id && Array.isArray(updates.family_variants) ? updates.family_variants
        : product.family_variants?.map((variant) => variant.id === id ? { ...variant, ...updates } : variant),
    } as Product);
    setProductModal((cur) => cur ? patch(cur) : cur);
    setProducts((cur) => cur.map(patch));
    setRecent((cur) => cur.map(patch));
    setFrequent((cur) => cur.map(patch));
  }, []);

  // ---------- Derived ----------
  const totals = useMemo(
    () => computeTotals(s.lines, s.projectDiscount, s.categoryDiscounts, s.roomDiscounts),
    [s.lines, s.projectDiscount, s.categoryDiscounts, s.roomDiscounts],
  );

  const lineBreakdownById = useMemo(() => Object.fromEntries(
    computeLineBreakdown(s.lines, s.projectDiscount, s.categoryDiscounts, s.roomDiscounts).map(row => [row.line.id, row]),
  ), [s.lines, s.projectDiscount, s.categoryDiscounts, s.roomDiscounts]);

  const wcCombinationsById = useMemo(() => wcCombinations(s.lines, lineBreakdownById), [s.lines, lineBreakdownById]);

  const categoryById: Record<string, string> = useMemo(
    () => Object.fromEntries(categories.map((c) => [c.id, c.name])),
    [categories],
  );

  const usedCategoryIds = useMemo(
    () => Array.from(new Set(s.lines.map((l) => l.category_id).filter(Boolean))) as string[],
    [s.lines],
  );

  const pickerList: Product[] = pickerTab === "recent" ? recent : pickerTab === "frequent" ? frequent : products;

  const flatRows: BuilderRow[] = useMemo(() => {
    const room = s.activeRoom;
    const roomLines = quotationRoomLines(s, room);
    const subtotal = roomLines.reduce((sum, line) => sum + (lineBreakdownById[line.id]?.net || 0), 0);
    return [
      { kind: "room-header", id: `hdr-${room}`, roomName: room, itemCount: roomLines.length, subtotal, roomDiscount: s.roomDiscounts[room] || null },
      ...roomLines.map((line): BuilderRow => {
        const resolved = lineMedia.get(line.id);
        const matchesSavedLine = resolved && resolved.line.product_id === line.product_id && resolved.line.sku === line.sku && resolved.line.image === line.image;
        return { kind: "line", id: line.id, line: matchesSavedLine ? { ...line, ...resolved.media } : line };
      }),
    ];
  }, [s, lineBreakdownById, lineMedia]);

  // ---------- Mutations ----------
  const setCustomer = useCallback((id: string, selected?: Customer) => {
    const mutationKey = quotationMutationKey();
    if (persistedIdRef.current || id === history.state.customerId || mutations.isDeleting(mutationKey)) return;
    Haptics.selectionAsync();
    const customer = selected || customers.find((item) => item.id === id);
    history.apply((cur) => ({
      ...cur,
      customerId: id,
      header: {
        ...cur.header,
        phone: customer?.phone || "",
        // A selected customer supplies the default, but the draft owns this
        // snapshot after that so customer-profile edits cannot rewrite a quote.
        address: customer?.address || "",
        projectName: customer?.property_name || cur.header.projectName,
        referrerId: customer?.referrer_id || null,
        referrerName: customer?.referrer_name || "",
        referrerType: customer?.referrer_type || null,
      },
    }));
  }, [history, customers, mutations, quotationMutationKey]);

  const createCustomer = useCallback(async (data: QuotationCustomerInput) => {
    if (persistedIdRef.current) return null;
    const generation = documentGeneration.current;
    try {
      const created = await api.post<Customer>("/customers", {
        name: data.name, phone: data.phone || null, address: data.address || null,
        ...(data.source ? { identity_source_customer_id: data.source.id, identity_source_floor_id: data.source.floor_id }
          : { request_key: data.requestKey }),
      }, { floorId: activeFloorId });
      if (generation !== documentGeneration.current) return null;
      setCustomers((cur) => cur.some(item => item.id === created.id) ? cur : [created, ...cur]);
      setCustomer(created.id, created);
      toast.success(data.source ? `${created.name} selected` : `${created.name} added`);
      return created.id;
    } catch (e: any) {
      toast.error(e?.detail || "Could not create customer");
      return null;
    }
  }, [setCustomer, activeFloorId]);

  const importCustomerFromGround = useCallback(async (sourceCustomerId: string) => {
    if (persistedIdRef.current) return false;
    const generation = documentGeneration.current;
    try {
      const result = await api.post<{ customer: Customer; defaults?: { phone?: string; project_name?: string; notes?: string } }>(
        "/customers/import-from-floor", { source_customer_id: sourceCustomerId, target_floor_id: activeFloorId }, { floorId: activeFloorId },
      );
      if (generation !== documentGeneration.current || persistedIdRef.current) return false;
      setCustomers((current) => current.some((customer) => customer.id === result.customer.id)
        ? current : [result.customer, ...current]);
      history.apply((current) => ({
        ...current,
        customerId: result.customer.id,
        notes: result.defaults?.notes || current.notes,
        header: {
          ...current.header,
          phone: result.defaults?.phone || current.header.phone,
          address: result.customer.address || current.header.address,
          projectName: result.defaults?.project_name || current.header.projectName,
        },
      }));
      toast.success(result.defaults?.project_name ? `Customer and ${result.defaults.project_name} details applied` : "Customer details applied");
      return true;
    } catch (e: any) {
      toast.error(e?.detail || "Could not import Ground Floor customer");
      return false;
    }
  }, [history, activeFloorId]);

  const persistReferrer = useCallback((type: "architect" | "interior_designer" | null, id: string) => {
    if (!quotationId) return;
    const generation = documentGeneration.current;
    void mutations.save(quotationMutationKey(quotationId), async () => {
      if (generation !== documentGeneration.current) return null;
      try {
        const saved = await api.patch<{ updated_at?: string }>(`/quotations/${quotationId}`, {
          referrer_type: type,
          referrer_id: id,
          expected_updated_at: serverSavedAtRef.current || undefined,
        }, { floorId: activeFloorId });
        if (generation !== documentGeneration.current) return null;
        serverSavedAtRef.current = saved.updated_at || serverSavedAtRef.current;
        return quotationId;
      } catch (error: any) {
        if (generation === documentGeneration.current) {
          toast.error(error?.status === 409 ? "This quotation changed elsewhere. Reopen it before saving." : "Could not update the referrer. Please retry.");
        }
        return null;
      }
    });
  }, [quotationId, activeFloorId, mutations, quotationMutationKey]);

  const setReferrer = useCallback((type: "architect" | "interior_designer", id: string, name: string) => {
    history.apply((cur) => ({ ...cur, header: { ...cur.header, referrerType: type, referrerId: id, referrerName: name } }));
    persistReferrer(type, id);
  }, [history, persistReferrer]);

  const clearReferrer = useCallback(() => {
    history.apply((cur) => ({ ...cur, header: { ...cur.header, referrerType: null, referrerId: null, referrerName: "" } }));
    persistReferrer(null, "");
  }, [history, persistReferrer]);

  const applyReferrerDetails = useCallback((referrer: Referrer) => {
    setReferrers(current => current.map(item => item.id === referrer.id
      ? { ...item, ...referrer, customers_acquired: item.customers_acquired }
      : item).sort((a, b) => a.name.localeCompare(b.name)));
  }, []);

  const createReferrer = useCallback<BuilderApi["createReferrer"]>(async (data) => {
    if (referrerCreatePending.current) return null;
    referrerCreatePending.current = true;
    const generation = documentGeneration.current;
    try {
      const created = await api.post<Referrer>("/referrers", data, { floorId: activeFloorId });
      if (generation !== documentGeneration.current) return null;
      setReferrers((cur) => [...cur.filter(item => item.id !== created.id), created].sort((a, b) => a.name.localeCompare(b.name)));
      setReferrer(created.type, created.id, created.name);
      toast.success(`${created.name} added`);
      return created.id;
    } catch (e: any) {
      toast.error(e?.detail || "Could not create referrer");
      return null;
    } finally { referrerCreatePending.current = false; }
  }, [setReferrer, activeFloorId]);

  const applyHistory = history.apply;
  const requestAccessoryChoice = useCallback((product: Product, variant: ProductVariant | undefined, commit: AccessoryChoice["commit"]) => {
    const groups = mustBuyGroups(product, variant);
    const unavailable = groups.filter(group => group.options.length === 0);
    if (unavailable.length) {
      const missing = unavailable.flatMap(group => group.unresolved.length ? group.unresolved : group.skus);
      toast.error(["Required accessories are unavailable", missing.join(", ")].filter(Boolean).join(" · "));
      return true;
    }
    const generation = documentGeneration.current;
    if (pendingAccessoryChoice.current?.generation === generation) return true;
    const choiceGroups = groups.filter(group => group.options.length > 1);
    if (!choiceGroups.length) return false;
    const choice = { productName: variant?.name || product.name, groups: choiceGroups, selected: [], generation, commit };
    pendingAccessoryChoice.current = choice;
    setAccessoryRequest(choice);
    return true;
  }, []);
  const resolveAccessoryChoice = useCallback((productId?: string, step?: number) => {
    const choice = pendingAccessoryChoice.current;
    if (!choice) return;
    if (productId && choice.generation === documentGeneration.current) {
      if (step !== choice.selected.length || !choice.groups[step]?.options.some(part => part.product_id === productId)) return;
      const selected = [...choice.selected, productId];
      if (selected.length < choice.groups.length) {
        const next = { ...choice, selected };
        pendingAccessoryChoice.current = next;
        setAccessoryRequest(next);
        return;
      }
      pendingAccessoryChoice.current = null;
      setAccessoryRequest(null);
      choice.commit(selected);
      return;
    }
    pendingAccessoryChoice.current = null;
    setAccessoryRequest(null);
  }, []);

  const commitProductAdd = useCallback((p: Product, variant: ProductVariant | undefined, room: string,
      quantity: number, notes?: string, accessoryProductIds?: string[]) => {
    Haptics.selectionAsync();
    playAddProductSound();
    applyHistory((cur) => {
      if (!cur.rooms.includes(room)) return cur;
      const existingIds = new Set(cur.lines.map((line) => line.id));
      return {
        ...cur,
        // One history transaction adds both the visible product and its
        // configured rough-in. Repeated adds increment each matching line,
        // so staff never need to type the conceal SKU again.
        lines: addProductAndConcealedPart(
          cur.lines, p, variant, room,
          (productId) => `${productId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          quotationProductImages(p, variant), quantity, notes, accessoryProductIds,
        ).map((line) => existingIds.has(line.id) || line.area ? line : {
          ...line,
          area: suggestedProductArea(line.name, categoryById[line.category_id || ""]),
        }),
      };
    });
  }, [applyHistory, categoryById]);
  const addFromProduct = useCallback<BuilderApi["addFromProduct"]>((p, variant, quantity = 1, notes, onAccessoryAdded) => {
    if (!Number.isFinite(quantity) || quantity <= 0) return false;
    if (catalogPriceUnknown(p, variant)) {
      openProductModal(p, variant);
      toast.error("Enter a selling price in product details before adding this item");
      return false;
    }
    const room = stateRef.current.activeRoom;
    if (requestAccessoryChoice(p, variant, (accessoryProductIds) => {
      if (!stateRef.current.rooms.includes(room)) {
        toast.error("The selected room has changed. Add the product again.");
        return;
      }
      commitProductAdd(p, variant, room, quantity, notes, accessoryProductIds);
      toast.success(`${variant?.name || p.name} added with required accessories`);
      onAccessoryAdded?.();
    })) return false;
    commitProductAdd(p, variant, room, quantity, notes);
    return true;
  }, [commitProductAdd, openProductModal, requestAccessoryChoice]);

  // ---------- Seed from Catalog's "Add to quotation" CTA ----------
  const appliedInitialProductRef = useRef(false);
  useEffect(() => {
    if (!initialProductId || !activeFloorId || appliedInitialProductRef.current) return;
    appliedInitialProductRef.current = true;
    (async () => {
      try {
        const prod = await api.get<Product>(catalogProductDetailPath(initialProductId, initialCatalogEntryId), { floorId: activeFloorId });
        if (prod.price_unknown) {
          openProductModal(prod);
          return;
        }
        if (addFromProduct(prod)) toast.success(`${prod.name} added to quotation`);
      } catch {
        toast.error("Could not add that product automatically — search for it below");
      }
    })();
  }, [initialProductId, initialCatalogEntryId, addFromProduct, activeFloorId, openProductModal]);

  const appliedInitialGodownRef = useRef<string | null>(null);
  useEffect(() => {
    const seedKey = `${activeFloorId}:${initialGodownStockId}:${initialGodownVariant ?? "base"}`;
    if (!initialGodownStockId || !activeFloorId || appliedInitialGodownRef.current === seedKey) return;
    const controller = new AbortController();
    const generation = documentGeneration.current;
    (async () => {
      try {
        const lot = await api.get<GodownLot & { category_id?: string | null }>(`/godown-stock/${encodeURIComponent(initialGodownStockId)}`, { floorId: activeFloorId, signal: controller.signal });
        if (controller.signal.aborted || generation !== documentGeneration.current) return;
        const selected = godownQuotationPrice(lot, initialGodownVariant);
        appliedInitialGodownRef.current = seedKey;
        applyHistory(cur => ({ ...cur, lines: [...cur.lines, {
          id: `godown-${lot.id}-${Date.now()}`, product_id: lot.product_id!, sku: lot.sku, name: lot.name,
          image: lot.image || null, category_id: lot.category_id || null, room: cur.activeRoom,
          area: suggestedProductArea(lot.name, categoryById[lot.category_id || ""]), qty: 1, unit_price: selected.price,
          mrp: null, discount_pct: null, finish: lot.finish || null,
          description: selected.label ? `Price variant: ${selected.label}` : null,
          godown_stock_id: lot.id,
          godown_source_customer_name: lot.source_customer_name || null,
          godown_source_purchased_at: lot.source_purchased_at || null,
          godown_transferred_at: lot.transferred_at || null,
        }] }));
        toast.success(`${lot.name} added from godown stock — select a customer to reserve it`);
      } catch (e: any) {
        if (!controller.signal.aborted && generation === documentGeneration.current) toast.error(e?.detail || e?.message || "That godown lot is no longer available");
      }
    })();
    return () => controller.abort();
  }, [initialGodownStockId, initialGodownVariant, activeFloorId, applyHistory, categoryById]);

  const updateLine = useCallback((id: string, patch: Partial<Line>, coalesceKey?: string) =>
    history.apply(
      (cur) => {
        const parent = cur.lines.find((line) => line.id === id);
        if (!parent || parent.included_for_line_id) return cur;
        if (patch.qty != null && (!Number.isFinite(patch.qty) || patch.qty <= 0)) return cur;
        const nextParent = { ...parent, ...patch };
        return {
          ...cur,
          lines: cur.lines.map((line) => {
            if (line.id === id) return nextParent;
            if (line.included_for_line_id === id) {
              return {
                ...line,
                ...(patch.qty != null ? { qty: nextParent.qty * (line.included_qty_per_parent || 1) } : {}),
                // Included parts follow their parent in presentation exports,
                // including when staff edit its area individually.
                ...("area" in patch ? { area: nextParent.area } : {}),
              };
            }
            return line;
          }),
        };
      },
      { coalesceKey: coalesceKey ? `${coalesceKey}:${id}` : undefined },
    ),
  [history]);

  const removeLine = useCallback((id: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    history.apply((cur) => {
      const target = cur.lines.find((line) => line.id === id);
      if (!target || target.included_for_line_id) return cur;
      return { ...cur, lines: cur.lines.filter((line) => line.id !== id && line.included_for_line_id !== id) };
    });
  }, [history]);

  // Cancellation is deliberately distinct from a normal draft-line delete.
  // For a saved customer order the backend also cancels the unfulfilled
  // purchase line and reconciles payment/follow-up records, preserving the
  // reason in its audit trail. A local draft has no downstream records yet.
  const cancelLine = useCallback(async (id: string) => {
    const target = history.state.lines.find((line) => line.id === id);
    if (target?.included_for_line_id) {
      toast.error("This included part follows its selected product");
      return false;
    }
    if (!quotationId) {
      removeLine(id);
      toast.success("Product removed from the draft");
      return true;
    }
    const generation = documentGeneration.current;
    try {
      if (!(await persistSnapshot(stateRef.current))) return false;
      return !!(await mutations.save(quotationMutationKey(quotationId), async () => {
        if (generation !== documentGeneration.current) return null;
        const linkedIds = stateRef.current.lines.filter(line => line.included_for_line_id === id).map(line => line.id);
        const options = { floorId: activeFloorId };
        const confirmed = await confirmQuotationLineCancellation(
          quotationId, id, linkedIds,
          () => api.post<CancelledQuotation>(`/quotations/${quotationId}/items/${id}/cancel`, {
            reason: "Cancelled from the customer quotation workspace",
            expected_updated_at: serverSavedAtRef.current || undefined,
          }, options),
          () => api.get<CancelledQuotation>(`/quotations/${quotationId}?view=editor`, { ...options, cacheMs: 0 }),
        );
        if (generation !== documentGeneration.current || !(await restoreQuotation(quotationId, false, false, confirmed))) return null;
        toast.success("Product cancelled and customer balance refreshed");
        return quotationId;
      }));
    } catch (error: any) {
      // A fulfilled purchase line or completed-payment reconciliation needs a
      // purchasing/refund adjustment. Surface the API's concrete instruction
      // rather than locally changing the quotation and losing that context.
      toast.error(error?.detail || error?.message || "Could not cancel this product");
      return false;
    }
  }, [quotationId, activeFloorId, removeLine, restoreQuotation, history.state.lines, persistSnapshot, mutations, quotationMutationKey]);

  const duplicateLine = useCallback((id: string) => {
    Haptics.selectionAsync();
    history.apply((cur) => {
      const idx = cur.lines.findIndex((l) => l.id === id);
      if (idx < 0) return cur;
      const original = cur.lines[idx];
      if (original.included_for_line_id) return cur;
      const copy = { ...original, id: `${original.product_id}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, included_for_line_id: null, included_qty_per_parent: null };
      const includedCopies = cur.lines.filter((line) => line.included_for_line_id === original.id)
        .map((line, itemIdx) => ({ ...line, id: `${copy.id}-part-${itemIdx}`, included_for_line_id: copy.id }));
      const after = cur.lines.reduce((position, line, index) =>
        line.included_for_line_id === original.id ? Math.max(position, index) : position, idx);
      const next = [...cur.lines];
      next.splice(after + 1, 0, copy, ...includedCopies);
      return { ...cur, lines: next };
    });
  }, [history]);

  const moveLineToNextRoom = useCallback((id: string) => {
    history.apply((cur) => {
      const l = cur.lines.find((x) => x.id === id);
      if (!l) return cur;
      const rootId = l.included_for_line_id || l.id;
      const root = cur.lines.find((line) => line.id === rootId) || l;
      const idx = cur.rooms.indexOf(root.room || "");
      const nextRoom = cur.rooms[(idx + 1) % cur.rooms.length];
      return { ...cur, lines: cur.lines.map((x) => (x.id === rootId || x.included_for_line_id === rootId ? { ...x, room: nextRoom } : x)) };
    });
    Haptics.selectionAsync();
  }, [history]);

  const moveLine = useCallback((id: string, direction: -1 | 1) => {
    history.apply(cur => {
      const lines = moveQuotationLine(cur.lines, id, direction, line => quotationRoom(line, cur.rooms));
      if (lines === cur.lines) return cur;
      const order = quotationRoomLines({ ...cur, lines }, cur.activeRoom).map(line => line.id);
      return reorderQuotationRoom(cur, cur.activeRoom, order);
    });
  }, [history]);

  const moveRoom = useCallback((room: string, direction: -1 | 1) => {
    history.apply(cur => {
      const from = cur.rooms.indexOf(room), to = from + direction;
      if (from < 0 || to < 0 || to >= cur.rooms.length) return cur;
      const rooms = [...cur.rooms];
      [rooms[from], rooms[to]] = [rooms[to], rooms[from]];
      return { ...cur, rooms };
    });
  }, [history]);

  // Rooms
  const addRoom = useCallback((name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    history.apply((cur) => {
      if (cur.rooms.includes(trimmed)) return cur;
      return { ...cur, rooms: [...cur.rooms, trimmed], activeRoom: trimmed };
    });
  }, [history]);

  const renameRoom = useCallback((from: string, to: string) => {
    const trimmed = to.trim();
    if (!trimmed || trimmed === from) return;
    history.apply((cur) => {
      if (cur.rooms.includes(trimmed)) return cur;
      const rooms = cur.rooms.map((r) => (r === from ? trimmed : r));
      const lines = cur.lines.map((l) => (l.room === from ? { ...l, room: trimmed } : l));
      const collapsed = { ...cur.collapsedRooms };
      if (collapsed[from]) { collapsed[trimmed] = true; delete collapsed[from]; }
      const discounts = { ...cur.roomDiscounts };
      if (discounts[from]) { discounts[trimmed] = discounts[from]; delete discounts[from]; }
      const activeRoom = cur.activeRoom === from ? trimmed : cur.activeRoom;
      return { ...cur, rooms, lines, collapsedRooms: collapsed, activeRoom, roomDiscounts: discounts };
    });
  }, [history]);

  const duplicateRoom = useCallback((name: string) => {
    if (quotationRoomLines(stateRef.current, name).some(hasReservedStock)) {
      toast.error("Products reserved from Godown cannot be copied to another room.");
      return;
    }
    history.apply((cur) => {
      let copyName = `${name} (copy)`; let i = 2;
      while (cur.rooms.includes(copyName)) copyName = `${name} (copy ${i++})`;
      const clones = cloneRoomProducts(quotationRoomLines(cur, name), copyName, randomUUID);
      return { ...cur, rooms: [...cur.rooms, copyName], lines: [...cur.lines, ...clones], activeRoom: copyName };
    });
  }, [history]);

  const saveRoomProducts = useCallback(async (room: string, action: { increase: number } | { destination: string }) => {
    if (roomProductSaveRef.current) throw new Error("Wait for the current room change to finish.");
    const current = stateRef.current;
    if (current.activeRoom !== room) throw new Error("Select the source room again.");
    if (!current.customerId) throw new Error("Select a customer before saving this change.");
    const source = quotationRoomLines(current, room);
    const actionValue = "increase" in action ? action.increase : action.destination;
    let intent = roomProductIntent.current;
    if (intent?.base !== current || intent.room !== room || intent.action !== actionValue) {
      let lines: Line[];
      if ("increase" in action) {
        const preview = previewQuantityIncrease(source, action.increase);
        if (!preview || !validQuantityIncrease(preview)) throw new Error("These quantities cannot be increased together.");
        const quantities = new Map(preview.map(({ line, quantity }) => [line.id, quantity]));
        lines = current.lines.map(line => {
          const quantity = quantities.get(line.id);
          return quantity === undefined ? line : { ...line, qty: quantity };
        });
      } else {
        if (action.destination === room || !current.rooms.includes(action.destination) || quotationRoomLines(current, action.destination).length) {
          throw new Error("Choose an empty room to copy these products.");
        }
        const copies = cloneRoomProducts(source, action.destination, randomUUID);
        if (!copies.length) throw new Error("There are no eligible products to copy.");
        lines = [...current.lines, ...copies];
      }
      intent = { base: current, room, action: actionValue, snapshot: { ...current, lines } };
      roomProductIntent.current = intent;
    }
    roomProductSaveRef.current = true;
    setRoomProductSaveBusy(true);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    try {
      const { base, snapshot } = intent;
      const saved = await persistSnapshot(snapshot, true);
      if (saved) {
        history.apply(latest => latest === base ? snapshot : latest);
        roomProductIntent.current = null;
      }
      return saved;
    } finally {
      roomProductSaveRef.current = false;
      setRoomProductSaveBusy(false);
    }
  }, [history, persistSnapshot]);

  const deleteRoom = useCallback((name: string) => {
    if (history.state.rooms.length <= 1) {
      toast.error("Keep at least one room");
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    history.apply((cur) => {
      if (cur.rooms.length <= 1) return cur;
      const rooms = cur.rooms.filter((r) => r !== name);
      const lines = cur.lines.filter(line => line.room !== name);
      const activeRoom = cur.activeRoom === name ? (rooms[0] || DEFAULT_ROOMS[0]) : cur.activeRoom;
      const { [name]: _dropped, ...collapsed } = cur.collapsedRooms;
      const { [name]: _discount, ...roomDiscounts } = cur.roomDiscounts;
      return { ...cur, rooms, lines, activeRoom, collapsedRooms: collapsed, roomDiscounts };
    });
  }, [history]);

  const setActiveRoom = useCallback((name: string) =>
    history.apply((cur) => (!cur.rooms.includes(name) || cur.activeRoom === name ? cur : { ...cur, activeRoom: name }), { skipHistory: true }),
  [history]);

  const setProjectDiscount = useCallback((n: number) =>
    history.apply((cur) => ({ ...cur, projectDiscount: Math.max(0, Math.min(100, n)) })),
  [history]);

  const setCategoryDiscount = useCallback((cid: string, pct: number | null) =>
    history.apply((cur) => {
      const next = { ...cur.categoryDiscounts };
      if (pct == null) delete next[cid]; else next[cid] = Math.max(0, Math.min(100, pct));
      return { ...cur, categoryDiscounts: next };
    }),
  [history]);

  const setRoomDiscount = useCallback((room: string, cfg: RoomDiscount | null) =>
    history.apply((cur) => {
      const next = { ...cur.roomDiscounts };
      if (!cfg || cfg.value <= 0) delete next[room];
      else next[room] = { type: cfg.type, value: cfg.type === "percent" ? Math.max(0, Math.min(100, cfg.value)) : Math.max(0, cfg.value) };
      return { ...cur, roomDiscounts: next };
    }),
  [history]);

  const setNotes = useCallback((n: string) =>
    history.apply((cur) => ({ ...cur, notes: n }), { coalesceKey: "notes" }),
  [history]);

  const setProjectName = useCallback((v: string) =>
    history.apply((cur) => ({ ...cur, header: { ...cur.header, projectName: v } }), { coalesceKey: "hdr-project" }),
  [history]);
  const setPhone = useCallback((v: string) =>
    history.apply((cur) => ({ ...cur, header: { ...cur.header, phone: v } }), { coalesceKey: "hdr-phone" }),
  [history]);
  const setAddress = useCallback((v: string) =>
    history.apply((cur) => ({ ...cur, header: { ...cur.header, address: v } }), { coalesceKey: "hdr-address" }),
  [history]);
  const setReferenceSource = useCallback((v: string) =>
    history.apply((cur) => ({ ...cur, header: { ...cur.header, referenceSource: v } }), { coalesceKey: "hdr-ref" }),
  [history]);

  const onRoomDragEnd = useCallback(({ data }: { data: string[] }) =>
    history.apply((cur) => ({ ...cur, rooms: data })),
  [history]);

  const onLinesDragEnd = useCallback(({ data }: { data: BuilderRow[] }) => {
    const room = s.activeRoom;
    const orderedIds = data.filter(row => row.kind === "line").map(row => row.id);
    history.apply(cur => cur.activeRoom === room ? reorderQuotationRoom(cur, room, orderedIds) : cur);
  }, [history, s.activeRoom]);

  // Swap alternates
  const openSwap = useCallback(async (l: Line) => {
    if (l.included_for_line_id) return;
    setSwapSheet({ line_id: l.id, product_id: l.product_id });
    setSwapLoading(true); setSwapItems([]);
    try {
      const res = await api.get<{ items: Product[] }>(`/products/${l.product_id}/alternates?limit=20`, { floorId: activeFloorId });
      setSwapItems(res.items || []);
    } catch (e: any) {
      toast.error(e?.detail || "Could not load alternates");
    } finally {
      setSwapLoading(false);
    }
  }, [activeFloorId]);

  const applyLineReplacement = useCallback((id: string, target: Product, variant?: ProductVariant, accessoryProductIds?: string[]) => {
    Haptics.selectionAsync();
    applyHistory((c) => {
      const idx = c.lines.findIndex((l) => l.id === id);
      if (idx < 0 || c.lines[idx].included_for_line_id) return c;
      const src = c.lines[idx];
      const variantColour = variant?.colour ?? variant?.color;
      const finish = variant?.finish ?? variantColour ?? variant?.size ?? target.finish ?? target.colour ?? null;
      const displayName = variant?.name || target.name;
      const selectedProductId = variant?.id ?? target.id;
      const sku = variant?.sku ?? target.sku;
      if (src.product_id === selectedProductId && src.sku === sku) return c;
      const next = [...c.lines];
      const photos = quotationProductImages(target, variant);
      next[idx] = {
        ...src,
        product_id: selectedProductId,
        sku,
        name: displayName,
        image: photos[0] ?? null,
        image_candidates: photos.slice(1),
        category_id: target.category_id,
        unit_price: variant?.price ?? target.price,
        mrp: variant?.mrp ?? target.mrp,
        finish,
        availability: catalogAvailability(target, variant),
        description: variant?.description ?? target.description ?? null,
        family_key: target.family_key ?? src.family_key ?? null,
        // A godown allocation is for one exact SKU. Never carry its source
        // identifiers to a swapped product, otherwise the replacement could
        // be fulfilled from unrelated returned stock.
        godown_stock_id: null,
        godown_allocation_id: null,
        godown_source_customer_name: null,
        godown_source_purchased_at: null,
        godown_transferred_at: null,
        godown_allocated_at: null,
      };
      const replacement = next[idx];
      const selectedForDefaults: ProductVariant | undefined = variant;
      return {
        ...c,
        lines: syncDefaultIncludedParts(
          next, replacement, target, selectedForDefaults,
          (productId) => `${productId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          accessoryProductIds,
        ),
      };
    });
  }, [applyHistory]);
  const replaceLineProduct = useCallback((id: string, target: Product, variant?: ProductVariant) => {
    const original = stateRef.current.lines.find(line => line.id === id);
    if (!original || original.included_for_line_id) return;
    if (original.product_id === (variant?.id ?? target.id) && original.sku === (variant?.sku ?? target.sku)) return;
    if (requestAccessoryChoice(target, variant, (accessoryProductIds) => {
      const current = stateRef.current.lines.find(line => line.id === id);
      if (!current || current.product_id !== original.product_id || current.sku !== original.sku) {
        toast.error("The quotation line changed. Choose the product again.");
        return;
      }
      applyLineReplacement(id, target, variant, accessoryProductIds);
    })) return;
    applyLineReplacement(id, target, variant);
  }, [applyLineReplacement, requestAccessoryChoice]);

  const commitSwap = useCallback((target: Product, variant?: ProductVariant) => {
    if (!swapSheet) return;
    replaceLineProduct(swapSheet.line_id, target, variant);
    setSwapSheet(null); setSwapItems([]);
  }, [replaceLineProduct, swapSheet]);

  const closeSwap = useCallback(() => { setSwapSheet(null); setSwapItems([]); }, []);

  // Finalize
  const finalize = useCallback(async () => {
    const persistedId = await persist();
    if (!persistedId) return;
    if (canUpdateQuotation) onFinalize?.(persistedId);
  }, [persist, onFinalize, canUpdateQuotation]);

  // Builder controls issue commands only. The backend commits an EventOutbox
  // record and dispatches QuotationGenerated / OrderPlaced after commit.
  const generateOfficialQuotation = useCallback(async (includeDimensions = false) => {
    setWorkflowBusy(true);
    try {
      const persistedId = await persist();
      if (!persistedId) return;
      const customerName = customers.find((customer) => customer.id === s.customerId)?.name || "Customer";
      const safeCustomerName = customerName.replace(/[\\\\/:*?\"<>|]/g, "").trim().replace(/\s+/g, " ") || "Customer";
      const filename = `${safeCustomerName}.pdf`;
      await downloadApiFile(`/quotations/${persistedId}/pdf?include_dimensions=${includeDimensions}`, filename, "quotation PDF", activeFloorId);
    } catch (error: any) {
      toast.error(error?.detail || "Could not download quotation PDF");
    } finally {
      setWorkflowBusy(false);
    }
  }, [persist, customers, s.customerId, activeFloorId]);

  const generateQuotationExcel = useCallback(async () => {
    setWorkflowBusy(true);
    try {
      const persistedId = await persist();
      if (!persistedId) return;
      const customer = customers.find((item) => item.id === s.customerId);
      const name = (customer?.name || "Customer").replace(/[\\/:*?"<>|]/g, "").trim() || "Customer";
      await downloadApiFile(`/quotations/${persistedId}/xlsx`, `${name} Quotation.xlsx`, "quotation Excel", activeFloorId);
    } catch (error: any) {
      toast.error(error?.detail || "Could not download quotation Excel");
    } finally { setWorkflowBusy(false); }
  }, [persist, customers, s.customerId, activeFloorId]);

  const generateProductPpt = useCallback(async () => {
    setWorkflowBusy(true);
    try {
      const persistedId = await persist();
      if (!persistedId) return;
      const customer = customers.find((item) => item.id === s.customerId);
      const name = (customer?.name || "Customer").replace(/[\\/:*?"<>|]/g, "").trim().replace(/\s+/g, " ") || "Customer";
      const date = new Date().toLocaleDateString("en-GB").replace(/\//g, "-");
      await downloadApiFile(`/quotations/${persistedId}/pptx`, `${name} PPT ${date}.pptx`, "product PPT", activeFloorId);
    } catch (error: any) {
      toast.error(error?.detail || "Could not generate product PPT");
    } finally {
      setWorkflowBusy(false);
    }
  }, [persist, customers, s.customerId, activeFloorId]);

  const [pendingPriceReview, setPendingPriceReview] = useState<{ id: string; review: CatalogPriceReview } | null>(null);
  useEffect(() => { setPendingPriceReview(null); }, [activeFloorId]);
  useEffect(() => { setPendingPriceReview(current => current && current.id !== quotationId ? null : current); }, [quotationId]);

  const confirmOrder = useCallback(async (persistedId: string, choice?: "keep" | "latest", token?: string | null) => {
    setWorkflowBusy(true);
    try {
      const result = await api.post<{ count?: number; idempotent?: boolean }>(`/quotations/${persistedId}/place-order/confirm`, {
        project_name: s.header.projectName || null,
        catalog_price_choice: choice || null,
        catalog_price_token: token || null,
      }, { floorId: activeFloorId });
      setPendingPriceReview(null);
      await refreshRecentQuotations();
      toast.success(result.idempotent ? "Existing order opened safely" : `Order placed · ${result.count || 0} purchase order(s)`);
      onFinalize?.(persistedId);
    } catch (e: any) {
      if (e?.payload?.detail?.code === "catalog_price_review_required") {
        setPendingPriceReview({ id: persistedId, review: e.payload.detail.price_review });
      } else toast.error(typeof e?.detail === "string" ? e.detail : "Could not place order");
    } finally { setWorkflowBusy(false); }
  }, [s.header.projectName, refreshRecentQuotations, onFinalize, activeFloorId]);

  const placeOrder = useCallback(async () => {
    if (customerOutcome) {
      toast.error("This quotation has a recorded customer outcome. Create a new quotation for a new sale.");
      return;
    }
    if (workflowBusy) return;
    const persistedId = await persist();
    if (!persistedId) return;
    setWorkflowBusy(true);
    try {
      const preview = await api.get<{ price_review?: CatalogPriceReview }>(`/quotations/${persistedId}/place-order/preview`, { floorId: activeFloorId });
      if (preview.price_review?.changes.length) {
        setPendingPriceReview({ id: persistedId, review: preview.price_review });
        return;
      }
      await confirmOrder(persistedId);
    } catch (error: any) {
      toast.error(typeof error?.detail === "string" ? error.detail : "Could not review order prices");
    } finally { setWorkflowBusy(false); }
  }, [persist, workflowBusy, activeFloorId, confirmOrder, customerOutcome]);

  // Web-only: cmd/ctrl+K focuses search
  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // Save label string
  const saveLabel = saveState === "saving" ? "Saving…"
    : saveState === "error" ? "Save failed"
    : !canUpdateQuotation && (s.customerId || s.lines.length) ? "Local draft · Finish to save"
    : s !== lastSavedStateRef.current && (s.customerId || s.lines.length) ? (s.customerId ? "Unsaved changes" : "Choose a customer to save")
    : savedAt ? `Saved · ${savedAt.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}`
    : "Draft — no changes yet";

  // Memoized: without this, every add-product/state change built a brand-new
  // object here, which re-rendered EVERY useBuilder() consumer in the tree —
  // including closed sheets rendering null — producing the visible flicker
  // right after adding a product. Each field below is itself stable
  // (useCallback/useState setters) or a real state value that should trigger
  // a refresh, so this only produces a new reference when something the UI
  // actually depends on changes.
  const customerCompleted = Boolean(completionSnapshot?.completed && completionSnapshot.id === quotationId && completionSnapshot.customerId === s.customerId && completionSnapshot.floorId === activeFloorId);
  const value: BuilderApi = useMemo(() => ({
    history, s,
    customers, referrers, referrersLoading, referrersError, retryReferrers, categories, categoryById, referenceLoading, referenceError, retryReferenceData,
    q, setQ, pickerTab, setPickerTab, pickerList, products, productTotal, productLoading, productError, retryProducts,
    productHasMore, productLoadingMore, loadMoreProducts, recent, frequent, searchRef,
    selectedBrandIds, selectedCategoryIds, selectedSizes, setSelectedSizes,
    activeFloorId, brands, categoriesForRail, categoriesLoading, categoriesError, retryCategories, selectedBrandId, setSelectedBrandId, selectedCategoryId, setSelectedCategoryId,
    sortKey, setSortKey, favouriteIds, toggleFavourite,
    setProjectName, setPhone, setAddress, setReferenceSource,
    productModal, openProductModal, closeProductModal, patchProduct, initialModalVariant,
    customProductSheetOpen, setCustomProductSheetOpen,
    recentQuotations, refreshRecentQuotations, deleteQuotation, startNewQuotation,
    totals, usedCategoryIds, flatRows, lineBreakdownById, wcCombinationsById, recoveryDraft, recoveryBusy, recoveryError, recoveryCheckError, retryRecoveryCheck, restoreLocalDraft, dismissRecovery,
    quotationId, quotationNumber, quotationStatus, refreshQuotationStatus, customerCompleted, customerOutcome, saveState, savedAt, saveLabel, persist, finalize,
    workflowBusy, generateOfficialQuotation, generateQuotationExcel, generateProductPpt, placeOrder,
    setCustomer, createCustomer, importCustomerFromGround, customerSwitcherOpen, setCustomerSwitcherOpen,
    setReferrer, clearReferrer, createReferrer, applyReferrerDetails, referrerSwitcherOpen, setReferrerSwitcherOpen,
    addFromProduct, updateLine, replaceLineProduct, removeLine, cancelLine, duplicateLine, moveLineToNextRoom, moveLine, moveRoom,
    accessoryChoice, resolveAccessoryChoice,
    addRoom, renameRoom, duplicateRoom, deleteRoom, setActiveRoom, onRoomDragEnd, onLinesDragEnd, saveRoomProducts, roomProductSaveBusy,
    setProjectDiscount, setCategoryDiscount, setRoomDiscount, setNotes,
    swapItems, swapLoading, openSwap, commitSwap, closeSwap,
    discountSheet, setDiscountSheet,
    roomSheet, setRoomSheet, roomInput, setRoomInput,
    descSheet, setDescSheet,
    swapSheet,
    pickerSheetOpen, setPickerSheetOpen,
    quickAddProduct, setQuickAddProduct,
    inlineRenameRoom, setInlineRenameRoom, inlineRenameValue, setInlineRenameValue,
    assistantFocus, setAssistantFocus, assistantOpenMobile, setAssistantOpenMobile,
  }), [
    history, s,
    customers, referrers, referrersLoading, referrersError, retryReferrers, categories, categoryById, referenceLoading, referenceError, retryReferenceData,
    q, setQ, pickerTab, setPickerTab, pickerList, products, productTotal, productLoading, productError, retryProducts,
    productHasMore, productLoadingMore, loadMoreProducts, recent, frequent, searchRef,
    selectedBrandIds, selectedCategoryIds, selectedSizes, setSelectedSizes,
    activeFloorId, brands, categoriesForRail, categoriesLoading, categoriesError, retryCategories, selectedBrandId, setSelectedBrandId, selectedCategoryId, setSelectedCategoryId,
    sortKey, setSortKey, favouriteIds, toggleFavourite,
    setProjectName, setPhone, setAddress, setReferenceSource,
    productModal, openProductModal, closeProductModal, patchProduct, initialModalVariant,
    customProductSheetOpen, setCustomProductSheetOpen,
    recentQuotations, refreshRecentQuotations, deleteQuotation, startNewQuotation,
    totals, usedCategoryIds, flatRows, lineBreakdownById, wcCombinationsById, recoveryDraft, recoveryBusy, recoveryError, recoveryCheckError, retryRecoveryCheck, restoreLocalDraft, dismissRecovery,
    quotationId, quotationNumber, quotationStatus, refreshQuotationStatus, customerCompleted, customerOutcome, saveState, savedAt, saveLabel, persist, finalize,
    workflowBusy, generateOfficialQuotation, generateQuotationExcel, generateProductPpt, placeOrder,
    setCustomer, createCustomer, importCustomerFromGround, customerSwitcherOpen, setCustomerSwitcherOpen,
    setReferrer, clearReferrer, createReferrer, applyReferrerDetails, referrerSwitcherOpen, setReferrerSwitcherOpen,
    addFromProduct, updateLine, replaceLineProduct, removeLine, cancelLine, duplicateLine, moveLineToNextRoom, moveLine, moveRoom,
    accessoryChoice, resolveAccessoryChoice,
    addRoom, renameRoom, duplicateRoom, deleteRoom, setActiveRoom, onRoomDragEnd, onLinesDragEnd, saveRoomProducts, roomProductSaveBusy,
    setProjectDiscount, setCategoryDiscount, setRoomDiscount, setNotes,
    swapItems, swapLoading, openSwap, commitSwap, closeSwap,
    discountSheet, setDiscountSheet,
    roomSheet, setRoomSheet, roomInput, setRoomInput,
    descSheet, setDescSheet,
    swapSheet,
    pickerSheetOpen, setPickerSheetOpen,
    quickAddProduct, setQuickAddProduct,
    inlineRenameRoom, setInlineRenameRoom, inlineRenameValue, setInlineRenameValue,
    assistantFocus, setAssistantFocus, assistantOpenMobile, setAssistantOpenMobile,
  ]);

  if (!initialReady) {
    if (openingError) return <View style={{ flex: 1, justifyContent: "center", alignItems: "center" }}>
      <ErrorState title="Unable to load quotation" subtitle={openingError} onRetry={() => {
        setOpeningError(null);
        setOpeningAttempt(value => value + 1);
      }} />
      {onReturnToQuotations ? <Button label="Return to Quotations" variant="secondary" onPress={onReturnToQuotations} /> : null}
    </View>;
    return <View accessibilityLabel="Opening saved quotation" style={{ flex: 1, alignItems: "center", justifyContent: "center" }}><ActivityIndicator /></View>;
  }

  return <Ctx.Provider value={value}>{children}<QuotationPriceReviewSheet review={pendingPriceReview?.review || null} busy={workflowBusy} onClose={() => { if (!workflowBusy) setPendingPriceReview(null); }} onChoose={choice => { if (pendingPriceReview) void confirmOrder(pendingPriceReview.id, choice, pendingPriceReview.review.token); }} /></Ctx.Provider>;
}
