import { MarkQuotationSentSheet } from "@/src/components/MarkQuotationSentSheet";
import { QuotationCustomerAddress } from "@/src/components/customer/QuotationCustomerAddress";
import { ExistingTileCustomer, type TileCustomerSourceDetails } from "./ExistingTileCustomer";
import { clearsManualTileTotal, savedTileUnitRate, tileAreaForBoxes, tileBoxesForArea, tileLineTotal, tileQuotationBoxRate, tileRateWithoutCoverage, tileUnitRate } from "./tilePriceEdits";
import { formatDepartmentPhone } from "@/src/utils/phone";
import { tileProductName } from "./tileProductName";
import { useAuth } from "@/src/state/auth";
import { useActionAccess } from "@/src/hooks/use-permissions";
import { useInputActive } from "@/src/hooks/use-input-active";
import { useWorkspaceControlsCollapsed } from "@/src/components/mobile/WorkspaceControls";
import { canManageDestructiveData } from "@/src/constants/roles";
import { documentReferenceText } from "@/src/utils/referrer";
import { ReferrerField, type ReferrerValue } from "@/src/components/customer/ReferrerField";
import { CustomerIdentityChoice } from "@/src/components/customer/CustomerIdentityChoice";
import type { CustomerMatch } from "@/src/components/HomeCustomerSearch";
// TilesDocBuilder — Ground Floor → Tiles → Selection / Quotation.
// -----------------------------------------------------------------------------
// Each page renders as an editable on-screen replica of its official printed
// document (the PDFs the backend generates from the same record), backed by
// the existing quotation infrastructure: customers, autosave (silent PATCH),
// activity logging, the /quotations PDF endpoint and the Purchase Order
// workflow. Product rows are added manually with the "+" button (max 11) and
// filled through the text-only SKU/name picker; every populated value stays
// editable afterwards.
//
// Recorded design decision (Production readiness audit, 2026-07-23; revised
// 2026-08-03 — see the Production UI/UX Stabilization Milestone): the on-
// screen "paper" (SelectionPaper / QuotationPaper below) deliberately bypasses
// both the shared design-token system (colors.ts / tokens.ts) and the app's
// useBp() breakpoint standard. It renders inside a horizontal ScrollView on
// narrow viewports instead of reflowing, because it is a fixed-size, pixel-
// faithful replica of a specific printed form (see PAPER_W below), not a
// responsive app screen — reflowing it, shrinking it, or scaling it would
// let the on-screen editor drift away from what actually prints. This is
// still true and still intentional for desktop. Tablet screens lose a
// meaningful slice of their width to the navigation rail, so presenting an
// 820px paper there created a nested horizontal viewport. Tablets use the
// same reflowed editor as phones instead, while retaining the exact document
// model and generated PDF.
//
// Phones and tablets are different media, not smaller versions of the same
// one: a pixel-faithful A4 replica is not something anyone can usefully edit
// in the constrained content area beside the navigation. So below the
// phone/tablet breakpoint branches to `MobileTilesEditor` — a genuinely
// separate, application-first
// presentation (cards, sections, a product picker sheet) that calls the
// EXACT SAME `useTilesDoc()` hook as the paper: same document model, same
// autosave, same validation, same pricing/totals math, same backend calls.
// Nothing about persistence or business logic is duplicated — only the
// phone-width presentation differs. Both presentations always produce the
// identical PDF, because they edit the identical document.
import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, useWindowDimensions, View, type ViewStyle } from "react-native";
import { Text, TextInput } from "@/src/components/AppText";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";

import { WhatsAppQuotationSheet, prepareQuotationWhatsAppDraft, type WhatsAppQuotationDraft } from "@/src/components/quotation/WhatsAppQuotationSheet";
import { api } from "@/src/api/client";
import { toast } from "@/src/components/Toast";
import { ProductImage } from "@/src/components/ProductImage";
import { productImageList } from "@/src/components/quotation/helpers/media";
import { quotationLoadMessage, type QuotationCompletion, type QuotationMedia, type QuotationLineMedia } from "@/src/components/quotation/helpers/loadQuotation";
import { QuotationMutations } from "@/src/components/quotation/helpers/autosave";
import { builderDraftEpoch } from "@/src/components/quotation/helpers/draftStorage";
import { computeQuotationTotals } from "@/src/components/quotation/helpers/totals";
import type { Customer, Product } from "@/src/components/quotation/helpers/types";
import { Button, Card, ConfirmDialog, Dropdown, TextField } from "@/src/components/ds";
import { Disclosure } from "@/src/design/Disclosure";
import { Overlay } from "@/src/design/Overlay";
import { Menu, type MenuItem } from "@/src/design/navigationControls";
import { BuildConLogo } from "@/src/design/BrandLogo";
import { useBp } from "@/src/design/responsive";
import { colors, font, money, radius, spacing, type } from "@/src/theme/tokens";
import { downloadApiFile } from "@/src/utils/downloadFile";
import { TILES_FLOOR_ID } from "@/src/constants/floors";

import { TilesProductPicker, type ProductHistory } from "./TilesProductPicker";
import { TILE_IMAGE_ASPECT_RATIO } from "./tilePresentation";
import { tilePriceUnit, tileQuantityUnit, tileSourcePriceUnit, type TileQuantityUnit } from "./tileQuantityUnit";
import { followupLegacyReference } from "./followupReference";
import { canPlaceOrder, nextTilesAction, normalizeTilesStatus, tilesStage, tilesStageLabel } from "./tilesStage";
import { readTileDraft, writeTileDraft, removeTileDraft, tileDraftMatchesServer, type TileCustomerIntent, type TileDraft } from "./tileDraftStorage";

export type TilesDocType = "tiles_selection" | "tiles_quotation";
type TileSaveState = "idle" | "local" | "saving" | "saved" | "review" | "error";

const MAX_ROWS = 300; // soft cap only — the PDF auto-paginates, so this just guards against runaway input
const PAPER_W = 820;
const HEAD_GREY = "#D3D3D3";
const ZEBRA = "#F0F0F0";
const GRID = "#8A8A8A";
const SERIF = font.regular; // legacy field alias; document editing uses the app font

function TileImageCell({ uri, sku }: { uri: string[]; sku: string }) {
  const [cellWidth, setCellWidth] = useState(0);
  // A numeric size is intentional: percentage sizing in an RN-web table cell
  // can shrink to the source bitmap's intrinsic square. This guarantees every
  // quotation/selection tile is a visible 16:10 landscape strip.
  const imageWidth = cellWidth > 0 ? cellWidth : 144;
  return (
    <View style={{ width: "100%", alignItems: "center", justifyContent: "center" }} onLayout={(event) => setCellWidth(event.nativeEvent.layout.width)}>
      <ProductImage
        source={uri}
        contentFit="contain"
        frameInset={0}
        borderRadius={0}
        disableSkeleton
        frameBackground="#FFFFFF"
        style={{ width: imageWidth, height: imageWidth / TILE_IMAGE_ASPECT_RATIO }}
        accessibilityLabel="Quotation product image"
        fallbackLabel={sku}
      />
    </View>
  );
}

type TileRow = {
  key: string;
  lineId: string | null;
  productId: string | null;
  sku: string;
  categoryId: string | null;
  name: string;
  image: string | null;
  imageCandidates?: string[];
  mrp: number | null;
  catalogRate?: number | null;
  area: string;
  size: string;
  rateSqft: string;
  boxSqft: string;
  inferredCoverage?: number;
  offerRate: string;
  // True when Offer Rate is merely mirroring Rate/SQ.FT rather than a
  // customer-specific offer. This lets later rate edits continue to price
  // correctly without requiring the user to clear the displayed fallback.
  offerRateIsFallback: boolean;
  rateBox: string;
  totalBox: string;
  pcsBox: string;
  quantityUnit: TileQuantityUnit;
  priceBasis?: "box" | "sqft" | "piece" | "bag";
  packageWeightKg?: number | null;
  packagingUnit?: string | null;
  baseRatePerBag?: string;
  total: string;
  totalEdited: boolean;
  savedUnitRate?: number;
  savedLineTotal?: number;
  savedDiscountPct?: number;
  // Transient catalog data for a size picker. It is deliberately not sent in
  // quotation items: the selected sibling product is the persisted truth.
  availableSizes?: string[];
  finish?: string;
  finishVariants?: { id: string; finish: string; sku: string }[];
};

function rowPhotoSources(row: TileRow): string[] {
  return [row.image, ...(row.imageCandidates || [])].filter((url): url is string => !!url);
}

const TRANSPORTATION_STATUSES = {
  paid: "Paid",
  pending: "Not Paid / Pending",
  to_be_decided: "Charges To Be Decided",
  customer_arranged: "Customer Will Arrange Transportation",
  custom: "Custom",
} as const;
type TransportationStatus = keyof typeof TRANSPORTATION_STATUSES;

type TilesHeader = {
  customerName: string;
  phone: string;
  reference: string;
  docDate: string;
  attendedBy: string;
  preparedBy: string;
  address: string;
  docNumber: string;
  transportationFee: string;
  transportationStatus: TransportationStatus | "";
  transportationNote: string;
};

const EMPTY_TRANSPORTATION = { transportationFee: "", transportationStatus: "", transportationNote: "" } as const;

function transportationAcceptsAmount(status: TilesHeader["transportationStatus"]): boolean {
  return status !== "to_be_decided" && status !== "customer_arranged";
}

function enteredTransportationAmount(header: TilesHeader): number | null {
  const value = header.transportationFee.replace(/,/g, "").trim();
  if (!transportationAcceptsAmount(header.transportationStatus) || !value) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value) ? amount : NaN;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function defaultDocDate(docType: TilesDocType): string {
  const now = new Date();
  const dd = String(now.getDate()).padStart(2, "0");
  if (docType === "tiles_selection") {
    return `${dd}-${MONTHS[now.getMonth()]}-${String(now.getFullYear()).slice(2)}`;
  }
  return `${dd}-${String(now.getMonth() + 1).padStart(2, "0")}-${now.getFullYear()}`;
}

function parseDocDate(raw: string): Date | null {
  const text = (raw || "").trim();
  let m = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  m = text.match(/^(\d{1,2})[-/ ]([A-Za-z]{3,})[-/ ](\d{2,4})$/);
  if (m) {
    const month = MONTHS.findIndex((x) => m![2].toLowerCase().startsWith(x.toLowerCase()));
    if (month >= 0) {
      const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
      return new Date(year, month, Number(m[1]));
    }
  }
  return null;
}

function tileExportFilename(customerName: string, docDate: string, extension: "pdf" | "xlsx"): string {
  const d = parseDocDate(docDate) || new Date();
  const stamp = `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${d.getFullYear()}`;
  const name = (customerName || "Customer").trim().replace(/[\\/:*?"<>|]/g, "");
  return `${name} ${stamp}.${extension}`;
}

function readTileTotals(doc: { subtotal?: number; discount_total?: number; grand_total?: number; transportation_fee?: number }) {
  if (doc.subtotal == null || doc.grand_total == null) return null;
  return {
    subtotal: Number(doc.subtotal),
    discount: Number(doc.discount_total ?? 0),
    grandTotal: Number(doc.grand_total),
    transportation: Number(doc.transportation_fee ?? 0),
  };
}

function emptyRow(): TileRow {
  return {
    key: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    lineId: null, productId: null, sku: "", categoryId: null,
    name: "", image: null, mrp: null,
    area: "", size: "", rateSqft: "", boxSqft: "", offerRate: "", offerRateIsFallback: true, rateBox: "",
    totalBox: "", pcsBox: "", quantityUnit: "Box", total: "",
    totalEdited: false,
  };
}

function validTileSizes(sizes: unknown): string[] {
  return [...new Set(Array.isArray(sizes) ? sizes.map((size) => String(size || "").trim()).filter(Boolean) : [])];
}

const num = (text: string): number => {
  const value = parseFloat(String(text).replace(/,/g, ""));
  return Number.isFinite(value) ? value : 0;
};

// Offer rate is the selling rate. Per-piece products use it directly; boxed
// products use it as a per-square-foot rate before converting to rate/box.
function effectiveTileRate(row: TileRow): number {
  return row.offerRate.trim() !== "" ? num(row.offerRate) : num(row.rateSqft);
}

function derivedTileBoxRate(row: TileRow): number | null {
  if (row.quantityUnit !== "Box" || row.priceBasis === "box") return null;
  const sqft = num(row.boxSqft);
  return sqft > 0 ? Math.round(effectiveTileRate(row) * sqft * 100) / 100 : null;
}

// A line total is normally derived from its quantity and rate. Keeping this
// calculation in one place means the editor's visible per-product amount and
// the quotation subtotal cannot drift apart. A typed total remains an explicit
// override, matching the value persisted by buildItems().
function resolvedLineTotal(row: TileRow): number {
  return tileLineTotal(row);
}

function lineTotalInputValue(row: TileRow): string {
  // Preserve what the user is typing, including an in-progress blank value.
  if (row.totalEdited) return row.total;
  const total = resolvedLineTotal(row);
  return total > 0 ? String(Math.round(total * 100) / 100) : "";
}

function quantityUnitLabel(unit: TileQuantityUnit): string {
  return unit === "Pieces" ? "Piece" : unit;
}

function restoredQuantityUnit(value: unknown): TileQuantityUnit {
  const unit = String(value || "").trim().toLowerCase();
  if (["piece", "pieces", "pc", "pcs"].includes(unit)) return "Pieces";
  if (["bag", "bags"].includes(unit)) return "Bag";
  return unit === "sq. ft." ? "Sq. Ft." : "Box";
}

// ---------------------------------------------------------------------------
// Document state + persistence
// ---------------------------------------------------------------------------
function useTilesDoc(docType: TilesDocType, initialProductId?: string | null, initialQuotationId?: string | null) {
  const router = useRouter();
  const { staff } = useAuth();
  const accountId = staff?.id || "";
  const activeAccountId = useRef(accountId);
  activeAccountId.current = accountId;
  const { id, quotationId, followupId } = useLocalSearchParams<{ id?: string; quotationId?: string; followupId?: string }>();
  const routeId = initialQuotationId || id || quotationId;
  const sourceFollowupId = docType === "tiles_selection" && typeof followupId === "string" ? followupId : null;
  const draftRouteId = routeId || (sourceFollowupId ? `followup:${sourceFollowupId}` : null);
  const documentScope = `${accountId}:${docType}:${draftRouteId || "new"}`;
  const documentScopeRef = useRef(documentScope);
  const documentGenerationRef = useRef(0);
  if (documentScopeRef.current !== documentScope) documentGenerationRef.current += 1;
  documentScopeRef.current = documentScope;
  const documentGeneration = documentGenerationRef.current;
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const [docId, setDocId] = useState<string | null>(null);
  const [docNumberServer, setDocNumberServer] = useState<string | null>(null);
  const [status, setStatus] = useState<string>("draft");
  const [completionSnapshot, setCompletionSnapshot] = useState<{ id: string; customerId: string; completed: boolean } | null>(null);
  const [customerId, setCustomerId] = useState<string | null>(null);
  const customerIdRef = useRef<string | null>(null);
  const customerIntentRef = useRef<TileCustomerIntent | null>(null);
  const pausedCustomerReview = useRef<string | null>(null);
  const [customerReview, setCustomerReview] = useState<{ generation: number; name: string; phone: string; matches: CustomerMatch[] } | null>(null);
  const [customerSnapshot, setCustomerSnapshot] = useState<{ name: string; phone: string }>({ name: "", phone: "" });
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerLookupOwner, setCustomerLookupOwner] = useState<object | null>(null);
  const customerLookupActive = customerLookupOwner !== null;
  const setCustomerLookupActive = useCallback((active: boolean, owner: object) => {
    setCustomerLookupOwner(current => active ? owner : current === owner ? null : current);
  }, []);
  const [partner, setPartner] = useState<ReferrerValue>(null);
  const [legacyPartnerLabel, setLegacyPartnerLabel] = useState("");
  const [partnerEditVersion, setPartnerEditVersion] = useState(0);
  const partnerSavedVersion = useRef(0);
  const [header, setHeader] = useState<TilesHeader>({
    customerName: "", phone: "", reference: "", docDate: defaultDocDate(docType),
    attendedBy: "", preparedBy: "", address: "", docNumber: "", ...EMPTY_TRANSPORTATION,
  });
  const [rows, setRows] = useState<TileRow[]>([emptyRow()]);
  const [lineMedia, setLineMedia] = useState<{ scope: string; items: Map<string, { row: TileRow; media: QuotationLineMedia }> } | null>(null);
  const rowsWithMedia = useMemo(() => {
    if (lineMedia?.scope !== documentScope) return rows;
    return rows.map(row => {
      const resolved = row.lineId ? lineMedia.items.get(row.lineId) : undefined;
      if (!resolved || resolved.row.productId !== row.productId || resolved.row.sku !== row.sku || resolved.row.image !== row.image) return row;
      return { ...row, image: resolved.media.image ?? null, imageCandidates: resolved.media.image_candidates };
    });
  }, [rows, lineMedia, documentScope]);
  const [saveState, setSaveState] = useState<TileSaveState>("idle");
  const [serverTotals, setServerTotals] = useState<{ subtotal: number; discount: number; grandTotal: number; transportation: number } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [whatsappDraft, setWhatsappDraft] = useState<WhatsAppQuotationDraft | null>(null);
  const [workflowError, setWorkflowError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(Boolean(routeId));
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [localReady, setLocalReady] = useState(false);
  const [recoveryDraft, setRecoveryDraft] = useState<TileDraft<TilesHeader, TileRow, ReferrerValue> | null>(null);
  const draftEpoch = useRef(builderDraftEpoch());
  const serverSavedAtRef = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const editRevisionRef = useRef(0);
  const itemEditRevision = useRef(0);
  const savedItemRevision = useRef(0);
  const persistRef = useRef<() => Promise<string | null>>(async () => null);
  const [mutations] = useState(() => new QuotationMutations());
  const pendingFinishes = useRef(new Set<string>());
  const [finishRevision, setFinishRevision] = useState(0);
  const variantRequests = useRef<Record<string, number>>({});
  const persistedIdRef = useRef<string | null>(null);
  const createdDocumentRef = useRef<{ id: string; docType: TilesDocType } | null>(null);
  const createdDraftDocumentId = useRef<string | null>(null);
  const seededProductRef = useRef<string | null>(null);
  const seededFollowupRef = useRef<string | null>(null);
  const [followupError, setFollowupError] = useState<string | null>(null);
  const [followupAttempt, setFollowupAttempt] = useState(0);
  const clientDraftIdRef = useRef<string | null>(null);
  if (!clientDraftIdRef.current) clientDraftIdRef.current = randomUUID();
  const localSnapshot = {
    version: 1 as const, accountId, docType, routeId: draftRouteId, at: Date.now(),
    documentId: persistedIdRef.current || docId, number: docNumberServer, serverSavedAt: serverSavedAtRef.current,
    customerId: customerIdRef.current || customerId, customerSnapshot, customerIntent: customerIntentRef.current,
    header, rows, partner, legacyPartnerLabel,
    partnerEdited: partnerEditVersion > partnerSavedVersion.current, clientDraftId: clientDraftIdRef.current,
  };
  const localSnapshotRef = useRef(localSnapshot);
  localSnapshotRef.current = localSnapshot;

  const applyLocalDraft = useCallback((draft: TileDraft<TilesHeader, TileRow, ReferrerValue>, asCopy = false) => {
    clientDraftIdRef.current = asCopy ? randomUUID() : draft.clientDraftId;
    setHeader({
      ...EMPTY_TRANSPORTATION,
      ...draft.header,
      transportationFee: draft.header.transportationStatus === undefined && draft.header.transportationFee === "0" ? "" : draft.header.transportationFee,
      transportationStatus: Object.prototype.hasOwnProperty.call(TRANSPORTATION_STATUSES, draft.header.transportationStatus) ? draft.header.transportationStatus : "",
    });
    setRows(draft.rows.map(row => ({ ...row, ...(asCopy ? { lineId: null } : {}), availableSizes: undefined, finishVariants: undefined })));
    setCustomerId(draft.customerId); customerIdRef.current = draft.customerId;
    customerIntentRef.current = asCopy ? null : draft.customerIntent || null;
    setCustomerSnapshot(draft.customerSnapshot); setPartner(draft.partner); setLegacyPartnerLabel(draft.legacyPartnerLabel);
    setPartnerEditVersion(draft.partnerEdited ? 1 : 0); partnerSavedVersion.current = 0;
    serverSavedAtRef.current = asCopy ? null : draft.serverSavedAt;
    const restoredId = asCopy ? null : draft.documentId;
    persistedIdRef.current = restoredId; setDocId(restoredId); setDocNumberServer(asCopy ? null : draft.number);
    dirtyRef.current = true; editRevisionRef.current += 1; setSaveState("idle");
    itemEditRevision.current = editRevisionRef.current;
    if (!routeId && restoredId) { createdDocumentRef.current = { id: restoredId, docType }; router.setParams({ id: restoredId }); }
  }, [routeId, router, docType]);


  // Restore a saved document.
  useEffect(() => {
    // First autosave adds the new id to this same route. Its current draft
    // may include edits made while POST was pending; fetching that older
    // server snapshot would erase them before the next autosave.
    if (createdDocumentRef.current && createdDocumentRef.current.id === routeId && createdDocumentRef.current.docType === docType) {
      createdDocumentRef.current = null;
      setLoading(false);
      return;
    }
    let alive = true;
    const controller = new AbortController();
    setLocalReady(false); setRecoveryDraft(null); setBusy(null);
    setCustomerReview(null); pausedCustomerReview.current = null; customerIntentRef.current = null;
    draftEpoch.current = builderDraftEpoch();
    const local = accountId ? readTileDraft(accountId, docType, draftRouteId) : Promise.resolve(null);
    itemEditRevision.current = 0;
    savedItemRevision.current = 0;
    if (!routeId) {
      setLoading(false);
      // Reusing this route for a fresh document must not carry the previous
      // document's customer, ID or rows into the new draft scope.
      dirtyRef.current = false; persistedIdRef.current = null; customerIdRef.current = null; createdDraftDocumentId.current = null;
      serverSavedAtRef.current = null; clientDraftIdRef.current = randomUUID();
      setDocId(null); setDocNumberServer(null); setCustomerId(null); setCustomerSnapshot({ name: "", phone: "" });
      setHeader({ customerName: "", phone: "", reference: "", docDate: defaultDocDate(docType), attendedBy: "", preparedBy: "", address: "", docNumber: "", ...EMPTY_TRANSPORTATION });
      setRows([emptyRow()]); setPartner(null); setLegacyPartnerLabel(""); setPartnerEditVersion(0); partnerSavedVersion.current = 0;
      setStatus("draft"); setSaveState("idle");
      setRestoreError(null);
      void local.then(draft => {
        if (!alive || documentScopeRef.current !== documentScope) return;
        if (draft && !dirtyRef.current) {
          // A first-save response may have acquired an ID immediately before
          // interruption. Verify its current revision before resuming edits.
          if (draft.documentId) {
            setRecoveryDraft(draft);
          } else applyLocalDraft(draft);
        }
        setLocalReady(true);
      }).catch(() => { if (alive && documentScopeRef.current === documentScope) setRestoreError("Could not verify saved drafts. Check your connection and try again."); });
      return () => { alive = false; };
    }
    dirtyRef.current = false;
    persistedIdRef.current = null;
    setLoading(true);
    setSaveState("idle");
    setRestoreError(null);
    setPartner(null); setLegacyPartnerLabel(""); setPartnerEditVersion(0); partnerSavedVersion.current = 0;
    setLineMedia(null);
    setCompletionSnapshot(null);
    const path = `/quotations/${encodeURIComponent(routeId)}`;
    const options = { floorId: TILES_FLOOR_ID, signal: controller.signal };
    const current = () => alive && documentScopeRef.current === documentScope;
    (async () => {
      try {
        const [doc, draft] = await Promise.all([api.get<any>(`${path}?view=editor`, options), local]);
        if (!current()) return;
        if (doc.doc_type !== docType) {
          const canonicalRoute = doc.doc_type === "tiles_selection" ? "selection" : doc.doc_type === "tiles_quotation" ? "quotation" : null;
          toast.error(canonicalRoute ? "Opening this document in its correct workspace" : "That document is not a tile document");
          router.replace((canonicalRoute ? `/(admin)/tiles/${canonicalRoute}?id=${doc.id}` : "/(admin)/tiles") as any);
          return;
        }
        persistedIdRef.current = doc.id;
        serverSavedAtRef.current = doc.updated_at || null;
        setDocId(doc.id);
        setDocNumberServer(doc.number || null);
        setStatus(normalizeTilesStatus(doc.status || "draft"));
        setServerTotals(readTileTotals(doc));
        setCustomerId(doc.customer_id || null);
        customerIdRef.current = doc.customer_id || null;
        setCustomerSnapshot({ name: doc.customer_name || "", phone: doc.phone_snapshot || "" });
        setLegacyPartnerLabel(doc.referrer_name || doc.reference_source || "");
        setPartner(doc.referrer_id && doc.referrer_type ? { id: doc.referrer_id, type: doc.referrer_type, name: doc.referrer_name || "", company: doc.referrer_company } : null);
        const transportAmount = doc.transportation ? doc.transportation.amount : doc.transportation_fee || null;
        setHeader({
          customerName: doc.customer_name || "",
          phone: doc.phone_snapshot || "",
          reference: doc.reference_source || "",
          docDate: doc.doc_date || defaultDocDate(docType),
          attendedBy: doc.attended_by || "",
          preparedBy: doc.prepared_by || "",
          address: doc.address_snapshot || "",
          docNumber: doc.doc_number || doc.number || "",
          transportationFee: transportAmount != null ? String(transportAmount) : "",
          transportationStatus: doc.transportation?.status || "",
          transportationNote: doc.transportation?.note || "",
        });
        const restored: TileRow[] = (doc.items || []).map((it: any): TileRow => ({
          key: it.id || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          lineId: it.id || null,
          productId: it.product_id || null,
          sku: it.sku || "",
          categoryId: it.category_id || null,
          name: it.name || "",
          image: it.image || null,
          imageCandidates: it.image_candidates,
          mrp: it.mrp ?? null,
          catalogRate: it.catalog_price ?? (restoredQuantityUnit(it.quantity_unit) === "Pieces" ? it.rate_box ?? it.unit_price : null),
          packageWeightKg: it.package_weight_kg ?? null,
          packagingUnit: it.packaging_unit ?? null,
          baseRatePerBag: restoredQuantityUnit(it.quantity_unit) === "Bag"
            ? String(it.base_rate_per_bag ?? it.catalog_price ?? it.offer_rate ?? it.unit_price ?? "") : undefined,
          area: it.room || "",
          size: it.size || "",
          rateSqft: it.rate_sqft != null ? String(it.rate_sqft) : "",
          boxSqft: it.box_sqft != null ? String(it.box_sqft) : "",
          offerRate: it.offer_rate != null ? String(it.offer_rate) : (
            restoredQuantityUnit(it.quantity_unit) === "Bag" && it.unit_price != null ? String(it.unit_price) :
            it.rate_sqft != null && (docType === "tiles_selection" || (it.price_basis !== "piece" && it.price_basis !== "box" && restoredQuantityUnit(it.quantity_unit) !== "Pieces"))
              ? String(it.rate_sqft) : ""
          ),
          offerRateIsFallback: it.offer_rate == null || it.offer_rate === it.rate_sqft,
          rateBox: it.rate_box != null ? String(it.rate_box) : (it.unit_price != null ? String(it.unit_price) : ""),
          totalBox: it.qty ? String(it.qty) : "",
          pcsBox: it.pcs_per_box == null ? "" : String(it.pcs_per_box),
          quantityUnit: restoredQuantityUnit(it.quantity_unit),
          priceBasis: it.price_basis || (restoredQuantityUnit(it.quantity_unit) === "Pieces" ? "piece" : "sqft"),
          total: it.net_amount != null ? String(it.net_amount) : "",
          totalEdited: false,
          finish: it.finish || undefined,
          ...(docType === "tiles_quotation" ? {
            savedUnitRate: savedTileUnitRate(it),
            savedLineTotal: it.net_amount == null ? undefined : Number(it.net_amount),
            savedDiscountPct: it.discount_pct == null ? undefined : Number(it.discount_pct),
          } : {}),
        }));
        setRows(restored.length ? restored : [emptyRow()]);
        if (draft) {
          if (tileDraftMatchesServer(draft, doc)) applyLocalDraft(draft);
          else setRecoveryDraft(draft);
        }
        void api.get<QuotationCompletion>(`${path}/completion`, options).then(result => {
          if (current()) setCompletionSnapshot({ id: doc.id, customerId: doc.customer_id, completed: result.purchase_completion_status === "completed" });
        }).catch(() => {});
        if (restored.length) {
          void api.get<QuotationMedia>(`${path}/media`, options).then(result => {
            if (!current() || result.updated_at !== doc.updated_at) return;
            const savedRows = new Map<string, TileRow>(restored.map((row: TileRow) => [row.lineId || "", row]));
            const images = new Map<string, { row: TileRow; media: QuotationLineMedia }>();
            for (const media of result.items) {
              const row = savedRows.get(media.id);
              if (row) images.set(media.id, { row, media });
            }
            setLineMedia({ scope: documentScope, items: images });
          }).catch(() => {});
        }
      } catch (error) {
        if (current()) setRestoreError(quotationLoadMessage(error, "tile document"));
      } finally {
        if (alive) { setLoading(false); setLocalReady(true); }
      }
    })();
    return () => { alive = false; controller.abort(); };
  }, [routeId, draftRouteId, docType, documentScope, router, restoreAttempt, accountId, applyLocalDraft]);

  const markDirty = useCallback((itemsChanged = false) => {
    dirtyRef.current = true;
    editRevisionRef.current += 1;
    if (itemsChanged) itemEditRevision.current = editRevisionRef.current;
    setSaveState("idle");
  }, []);

  // Store every rendered edit immediately, including incomplete names,
  // quantities and photo URLs. The network debounce never owns the only copy.
  useEffect(() => {
    if (!accountId || !localReady || loading || restoreError || recoveryDraft || !dirtyRef.current || mutations.isDeleting(documentScope)) return;
    let current = true;
    void writeTileDraft(localSnapshotRef.current, draftEpoch.current).then(() => {
      if (current) setSaveState(value => value === "idle" ? "local" : value);
    }).catch(() => { if (current) setSaveState("error"); });
    return () => { current = false; };
  }, [accountId, localReady, loading, restoreError, recoveryDraft, header, rows, partner, partnerEditVersion, customerId, customerSnapshot, docId, routeId, documentScope, mutations]);

  const setHeaderField = useCallback((field: Exclude<keyof TilesHeader, "transportationStatus">, value: string) => {
    setHeader((cur) => ({ ...cur, [field]: value }));
    markDirty();
  }, [markDirty]);

  const setTransportationStatus = useCallback((status: TransportationStatus) => {
    setHeader((cur) => ({
      ...cur,
      transportationStatus: status,
      transportationFee: transportationAcceptsAmount(status) ? cur.transportationFee : "",
    }));
    markDirty();
  }, [markDirty]);

  const updateRow = useCallback((key: string, patch: Partial<TileRow>) => {
    setRows((cur) => cur.map((row) => {
      if (row.key !== key) return row;
      const next = { ...row, ...patch };
      if ("offerRate" in patch) next.offerRateIsFallback = !(patch.offerRate ?? "").trim();
      if ("rateSqft" in patch && row.offerRateIsFallback) {
        next.offerRate = patch.rateSqft ?? "";
        next.offerRateIsFallback = true;
      }
      if (next.quantityUnit === "Pieces" || next.priceBasis === "box") {
        if ("rateBox" in patch) next.offerRate = patch.rateBox ?? "";
        else if ("offerRate" in patch) next.rateBox = patch.offerRate ?? "";
      }
      // Recalculate immediately when the selling rate or box coverage changes
      // so the on-screen total never lags behind the edited offer.
      if (next.quantityUnit === "Box" && ("offerRate" in patch || "boxSqft" in patch || ("rateSqft" in patch && row.offerRateIsFallback))) {
        const derived = derivedTileBoxRate(next);
        if (derived !== null) next.rateBox = String(derived);
        else if (next.priceBasis !== "box" && ("offerRate" in patch || ("rateSqft" in patch && row.offerRateIsFallback))) {
          const priorOffer = row.offerRate.trim() ? num(row.offerRate) : num(row.rateSqft);
          next.inferredCoverage = row.inferredCoverage ?? (priorOffer > 0 && num(row.rateBox) > 0 ? num(row.rateBox) / priorOffer : 1);
          next.rateBox = tileRateWithoutCoverage(next, next.offerRate);
        }
      }
      if (clearsManualTileTotal(patch)) {
        next.totalEdited = false;
        next.total = "";
        next.savedLineTotal = undefined;
        if (Object.keys(patch).some((field) => field !== "totalBox" && clearsManualTileTotal({ [field]: true }))) next.savedUnitRate = undefined;
      }
      if (next.quantityUnit === "Bag" && ("baseRatePerBag" in patch || "offerRate" in patch || "totalBox" in patch)) {
        next.savedLineTotal = undefined;
        next.savedDiscountPct = 0;
      }
      if ("total" in patch && next.quantityUnit !== "Bag") next.totalEdited = true;
      return next;
    }));
    markDirty(true);
  }, [markDirty]);

  const addRow = useCallback(() => {
    setRows((cur) => (cur.length >= MAX_ROWS ? cur : [...cur, emptyRow()]));
    markDirty(true);
  }, [markDirty]);

  const removeRow = useCallback((key: string) => {
    variantRequests.current[key] = (variantRequests.current[key] || 0) + 1;
    if (pendingFinishes.current.delete(key)) setFinishRevision(value => value + 1);
    setRows((cur) => {
      const next = cur.filter((row) => row.key !== key);
      return next.length ? next : [emptyRow()];
    });
    markDirty(true);
  }, [markDirty]);

  const loadRowSizes = useCallback(async (key: string, productId: string) => {
    try {
      const result = await api.get<{ available_sizes?: string[]; product: Product }>(`/products/${productId}/size-variants`, { floorId: TILES_FLOOR_ID });
      const availableSizes = validTileSizes(result.available_sizes);
      const product = result.product;
      const currentSize = String(product.size || product.dimensions || "").replace(/\s/g, "").replace(/×/g, "x").toLowerCase();
      const candidates = [product, ...(product.variants || [])];
      const finishVariants = candidates.filter(v => v.id && v.finish && String(v.size || v.dimensions || "").replace(/\s/g, "").replace(/×/g, "x").toLowerCase() === currentSize)
        .map(v => ({ id: v.id!, finish: v.finish!, sku: v.sku }));
      setRows((current) => current.map((row) => {
        if (row.key !== key || row.productId !== productId) return row;
        return { ...row, availableSizes, finish: row.finish || product.finish || "", finishVariants };
      }));
    } catch {
      // A missing/legacy family endpoint means this is simply not a
      // size-switchable style. The row remains read-only until a real size
      // list is available; linked catalog sizes must not become free text.
      setRows((current) => current.map((row) => row.key === key && row.productId === productId ? { ...row, availableSizes: [] } : row));
    }
  }, []);

  const applyProduct = useCallback((key: string, product: Product, history?: ProductHistory) => {
    variantRequests.current[key] = (variantRequests.current[key] || 0) + 1;
    if (pendingFinishes.current.delete(key)) setFinishRevision(value => value + 1);
    if (product.price_unknown) {
      toast.error(`Verify the supplier rate for ${product.name} in the catalogue before adding this tile.`);
      return false;
    }
    const [image = null, ...imageCandidates] = productImageList(product);
    if (!image && docType === "tiles_selection") {
      toast.error("This product has no image. Add a product image before including it in a tile selection.");
      return false;
    }
    const specs = product.specs || {};
    const chemical = specs.product_type === "tiles_chemicals";
    if (chemical && docType === "tiles_selection") {
      toast.error("Add Tiles Chemicals directly to a Tiles quotation.");
      return false;
    }
    if (chemical && (specs.price_unit !== "bag" || product.price == null)) {
      toast.error(`Verify the per-bag supplier rate for ${product.name} in the catalogue before quoting.`);
      return false;
    }
    const specText = (...keys: string[]): string => {
      for (const k of keys) {
        const v = (specs as any)[k];
        if (v != null && String(v).trim()) return String(v);
      }
      return "";
    };
    const sourceUnit = tileSourcePriceUnit(specs);
    const sourceLabel = tilePriceUnit(sourceUnit);
    const coverage = [specs.sqft_per_box, specs.box_sqft]
      .filter(value => typeof value === "number" || typeof value === "string")
      .map(Number)
      .find(value => Number.isFinite(value) && value > 0);
    const quantityUnit = tileQuantityUnit(sourceUnit, coverage);
    const priceBasis = quantityUnit === "Bag" ? "bag" : sourceLabel === "per piece" ? "piece" : sourceLabel === "per box" ? "box" : "sqft";
    // Reusing a prior quote can carry over a rate with the same basis. Box
    // coverage and packaging come from the selected catalog variant.
    const prior = history?.price_basis === priceBasis ? history : undefined;
    const sourceRate = product.price ?? product.mrp ?? 0;
    const boxSqft = priceBasis === "sqft" && quantityUnit === "Box" && coverage ? String(coverage) : "";
    const rateSqft = priceBasis === "sqft" ? String(prior?.rate_sqft ?? sourceRate) : "";
    const derivedRateBox = boxSqft ? String(Math.round(num(rateSqft) * num(boxSqft) * 100) / 100) : "";
    setRows((cur) => cur.map((row) => {
      if (row.key !== key) return row;
      const next: TileRow = {
        ...row,
        productId: product.id,
        sku: product.sku,
        categoryId: product.category_id || null,
        name: product.name,
        image,
        imageCandidates,
        mrp: product.mrp ?? null,
        catalogRate: product.price ?? product.mrp ?? null,
        size: chemical ? "" : product.size || product.dimensions || prior?.size || (row.quantityUnit === "Bag" ? "" : row.size),
        packageWeightKg: chemical ? specs.package_weight_kg ?? null : null,
        packagingUnit: chemical ? specs.packaging_unit || "Bag" : null,
        baseRatePerBag: chemical ? String(sourceRate) : undefined,
        rateSqft,
        boxSqft,
        inferredCoverage: undefined,
        savedUnitRate: undefined,
        savedLineTotal: undefined,
        savedDiscountPct: undefined,
        rateBox: chemical ? "" : priceBasis === "sqft" ? derivedRateBox : String(sourceRate),
        offerRate: chemical ? String(specs.offer_rate ?? sourceRate) : priceBasis === "sqft" ? rateSqft : String(sourceRate),
        offerRateIsFallback: true,
        pcsBox: chemical ? "" : docType === "tiles_quotation"
          ? specText("pcs_per_box", "pcs_box", "box_pieces")
          : quantityUnit === "Pieces" ? "" : specText("pcs_per_box", "pcs_box", "pcs"),
        // Quantities from a previous variant cannot be reused across units.
        totalBox: !row.productId || docType === "tiles_selection" ? row.totalBox || "1" : row.quantityUnit === quantityUnit ? row.totalBox : "",
        quantityUnit,
        priceBasis,
        totalEdited: false,
        availableSizes: chemical ? [] : validTileSizes(product.available_sizes),
        finish: chemical ? "" : product.finish || "",
        finishVariants: undefined,
      };
      return next;
    }));
    if (priceBasis === "sqft" && prior?.rate_sqft != null) toast.show(`Used ${customerId ? "this customer's" : ""} last rate for ${product.name}`.replace("  ", " "));
    markDirty(true);
    // The full product response may already include the metadata; querying
    // this canonical endpoint also covers catalog pages that omit it.
    if (!chemical) void loadRowSizes(key, product.id);
    return true;
  }, [markDirty, customerId, loadRowSizes, docType]);

  // Catalog's Ground Floor CTA deep-links here with a concrete product. Seed
  // only an unsaved document: an existing document URL always remains the
  // source of truth, even if a stale productId query parameter is present.
  const initialEmptyRowKey = rows.find((row) => !row.productId)?.key || rows[0]?.key;
  useEffect(() => {
    if (!localReady || recoveryDraft || !initialProductId || routeId || !initialEmptyRowKey || seededProductRef.current === initialProductId) return;
    seededProductRef.current = initialProductId;
    let alive = true;
    api.get<Product>(`/products/${initialProductId}`, { floorId: TILES_FLOOR_ID })
      .then((product) => {
        if (alive) applyProduct(initialEmptyRowKey, product);
      })
      .catch((error: any) => {
        if (alive) toast.error(error?.detail || "Couldn't add this tile to the quotation");
      });
    return () => { alive = false; };
  }, [applyProduct, initialEmptyRowKey, initialProductId, routeId, localReady, recoveryDraft]);

  const selectRowSize = useCallback(async (key: string, size: string) => {
    const row = rows.find((item) => item.key === key);
    if (!row?.productId || size === row.size) return;
    if (pendingFinishes.current.delete(key)) setFinishRevision(value => value + 1);
    const request = variantRequests.current[key] = (variantRequests.current[key] || 0) + 1;
    try {
      // Resolve by size on the backend so the current style/finish rules are
      // applied consistently. The returned sibling is a complete product.
      const resolution = await api.get<{ product: Product }>(`/products/${row.productId}/size-variants?size=${encodeURIComponent(size)}`, { floorId: TILES_FLOOR_ID });
      if (variantRequests.current[key] === request) applyProduct(key, resolution.product);
    } catch (e: any) {
      toast.error(e?.detail || "Couldn't change tile size");
    }
  }, [applyProduct, rows]);

  const selectRowFinish = useCallback(async (key: string, productId: string) => {
    const request = variantRequests.current[key] = (variantRequests.current[key] || 0) + 1;
    pendingFinishes.current.add(key);
    setFinishRevision(value => value + 1);
    try {
      const product = await api.get<Product>(`/products/${encodeURIComponent(productId)}`, { floorId: TILES_FLOOR_ID });
      if (variantRequests.current[key] !== request) return false;
      return applyProduct(key, product);
    } catch (e: any) {
      if (variantRequests.current[key] === request) toast.error(e?.detail || "Couldn't change tile finish");
      return false;
    } finally {
      if (variantRequests.current[key] === request && pendingFinishes.current.delete(key)) setFinishRevision(value => value + 1);
    }
  }, [applyProduct]);

  // ---- Persistence -------------------------------------------------------
  const buildItems = useCallback(() => {
    return rows
      .filter((row) => row.productId && row.name.trim())
      .map((row, index) => {
        const qty = num(row.totalBox);
        const manualTotal = num(row.total);
        const baseRateBox = tileUnitRate(row);
        const rateBox = row.quantityUnit !== "Bag" && row.totalEdited && manualTotal > 0 && qty > 0
          ? Math.round(manualTotal / qty * 100) / 100
          : baseRateBox;
        const unitPrice = rateBox;
        const priceBasis = row.priceBasis || (row.quantityUnit === "Pieces" ? "piece" : "sqft");
        let offerRate = row.offerRate.trim() ? num(row.offerRate) : null;
        if (row.quantityUnit === "Bag") {
          offerRate = unitPrice;
        } else if (row.quantityUnit === "Sq. Ft." && row.totalEdited && manualTotal > 0) {
          offerRate = unitPrice;
        } else if (offerRate == null && (docType === "tiles_selection" || priceBasis === "sqft")) {
          offerRate = row.rateSqft.trim() ? num(row.rateSqft) : docType === "tiles_selection" ? unitPrice : null;
        }
        const item: any = {
          product_id: row.productId, sku: row.sku, name: row.name.trim(),
          image: row.image, category_id: row.categoryId,
          room: row.area.trim() || null,
          qty, unit_price: unitPrice, rate_box: row.quantityUnit === "Sq. Ft." || row.quantityUnit === "Bag" ? null : rateBox,
          mrp: row.mrp,
          size: row.size.trim() || null,
          rate_sqft: row.rateSqft.trim() ? num(row.rateSqft) : null,
          box_sqft: row.boxSqft.trim() ? num(row.boxSqft) : null,
          offer_rate: offerRate,
          pcs_per_box: row.pcsBox.trim() || null,
          quantity_unit: row.quantityUnit,
          price_basis: priceBasis,
          ...(row.quantityUnit === "Bag" ? {
            product_type: "tiles_chemicals", package_weight_kg: row.packageWeightKg ?? null,
            packaging_unit: row.packagingUnit ?? null, base_rate_per_bag: num(chemicalBaseRate(row)),
          } : {}),
          finish: row.finish?.trim() || null,
          ...(docType === "tiles_quotation" ? { discount_pct: row.savedDiscountPct ?? null } : {}),
          sort_order: index,
        };
        if (row.lineId) item.id = row.lineId;
        return item;
      });
  }, [rows, docType]);

  // Show the same subtotal/transport/grand-total relationship immediately
  // while the debounced autosave round-trip is in flight.
  const hasUnsavedItemEdits = itemEditRevision.current > savedItemRevision.current;
  const previewTransportation = docType === "tiles_quotation" ? enteredTransportationAmount(header) || 0 : 0;
  const previewTotals = useMemo(() => {
    const lines = rows.flatMap((row) => {
      if (!row.productId || !row.name.trim()) return [];
      return [{ qty: 1, unitPrice: resolvedLineTotal(row) }];
    });
    const totals = computeQuotationTotals(lines, previewTransportation);
    const discount = docType === "tiles_quotation" ? Math.round(rows.reduce((sum, row) => {
      if (!row.productId || !row.name.trim() || row.totalEdited) return sum;
      return sum + num(row.totalBox) * tileUnitRate(row) - resolvedLineTotal(row);
    }, 0) * 100) / 100 : 0;
    if (docType === "tiles_quotation" && serverTotals && !hasUnsavedItemEdits) {
      return { ...serverTotals, transportation: totals.transportation,
        grandTotal: Math.round((serverTotals.grandTotal - serverTotals.transportation + totals.transportation) * 100) / 100 };
    }
    return {
      subtotal: Math.round((totals.subtotal + discount) * 100) / 100,
      discount,
      transportation: totals.transportation,
      grandTotal: totals.grandTotal,
    };
  }, [rows, previewTransportation, docType, serverTotals, hasUnsavedItemEdits]);

  const persist = useCallback(async ({ silent = true, review = false }: { silent?: boolean; review?: boolean } = {}): Promise<string | null> => {
    const savingRevision = editRevisionRef.current;
    const savingItemRevision = itemEditRevision.current;
    const run = async (): Promise<string | null> => {
      const current = () => mountedRef.current && documentScopeRef.current === documentScope && documentGenerationRef.current === documentGeneration;
      if (pendingFinishes.current.size) {
        if (!silent) toast.show("Wait for the selected finish to finish loading.");
        return null;
      }
      if (loading || !localReady || restoreError || recoveryDraft || !current() || (routeId && docId !== routeId)) return null;
      let id = persistedIdRef.current || docId;
      let name = header.customerName.trim();
      let phone = header.phone.trim();
      let address = header.address.trim();
      if (!name) {
        if (!silent) toast.show("Enter the customer name first");
        return null;
      }
      if (!silent && docType === "tiles_quotation" && !address) {
        toast.show("Enter the address before saving or generating the quotation");
        return null;
      }
      const transportationAmount = docType === "tiles_quotation" ? enteredTransportationAmount(header) : null;
      if (Number.isNaN(transportationAmount)) {
        if (!silent) toast.show("Enter a valid transportation amount or leave it blank.");
        return null;
      }
      const hasInvalidQuantity = rows.some((row) => row.productId && (!Number.isFinite(Number(row.totalBox)) || Number(row.totalBox) <= 0));
      if (hasInvalidQuantity) {
        // Do not silently convert a cleared/zero quantity into one box. This
        // preserves the user's input and makes Box/Piece quantities explicit.
        if (!silent) toast.show("Enter a quantity greater than zero for every product.");
        return null;
      }
      const invalidChemical = rows.find((row) => {
        if (!row.productId || row.quantityUnit !== "Bag") return false;
        const count = Number(row.totalBox.replace(/,/g, ""));
        const rates = [chemicalBaseRate(row), row.offerRate];
        return !Number.isSafeInteger(count) || count < 1
          || rates.some(rate => {
            const value = Number(rate.replace(/,/g, ""));
            return !rate.trim() || !Number.isFinite(value) || value < 0;
          });
      });
      if (invalidChemical) {
        if (!silent) toast.show("Enter a valid rate and offer rate and at least one whole bag.");
        return null;
      }
      if (customerIdRef.current && customerIdRef.current !== customerId) return null;
      setSaveState("saving");
      try {
      let cid = customerIdRef.current || customerId;
      let reusedCustomer = false;
      if (!cid) {
        const currentContact = () => current() && !customerIdRef.current
          && localSnapshotRef.current.header.customerName.trim() === name && localSnapshotRef.current.header.phone.trim() === phone;
        if (!currentContact()) return null;
        let intent = customerIntentRef.current;
        if (!intent || (intent.source && (intent.name !== name || intent.phone !== phone))) {
          customerIntentRef.current = null;
          const reviewKey = JSON.stringify([name, phone]);
          if (silent && !review && pausedCustomerReview.current === reviewKey) {
            setSaveState("review");
            return null;
          }
          const matches = await api.get<CustomerMatch[]>(`/customer-search/candidates?name=${encodeURIComponent(name)}&phone=${encodeURIComponent(phone)}`,
            { floorId: TILES_FLOOR_ID, cacheMs: 0 });
          if (!currentContact()) return null;
          if (matches.length) {
            pausedCustomerReview.current = reviewKey;
            setCustomerReview({ generation: documentGeneration, name, phone, matches });
            setSaveState("review");
            return null;
          }
          intent = { name, phone };
        }
        customerIntentRef.current = intent;
        if (accountId) await writeTileDraft({ ...localSnapshotRef.current, customerIntent: intent }, draftEpoch.current);
        if (!current()) return null;
        const created = await api.post<Customer>("/customers", {
          name: intent.name, phone: intent.phone || null, address: address || null, client_draft_id: clientDraftIdRef.current,
          ...(intent.source ? { identity_source_customer_id: intent.source.id, identity_source_floor_id: intent.source.floor_id } : {}),
        }, { floorId: TILES_FLOOR_ID });
        if (!current()) return null;
        if (intent.source) {
          if (!currentContact()) return null;
          reusedCustomer = true;
          name = created.name;
          phone = created.phone || "";
          address = address || created.address || "";
          setHeader(cur => ({ ...cur, customerName: name, phone, address: cur.address || address }));
        }
        cid = created.id;
        customerIdRef.current = created.id;
        setCustomerId(created.id);
        // A lost first response can replay the original contact after the
        // user corrected its name/phone. Save those corrections before the
        // quotation takes its customer snapshot; retain the ID on failure.
        if (!intent.source && (created.name !== name || (created.phone || "") !== phone)) {
          await api.patch(`/customers/${cid}`, { name, phone: phone || null }, { floorId: TILES_FLOOR_ID });
          if (!current()) return null;
        }
        setCustomerSnapshot({ name, phone });
        setCustomers((cur) => cur.some(item => item.id === created.id) ? cur : [{ ...created, name, phone }, ...cur]);
      } else if (name !== customerSnapshot.name || phone !== customerSnapshot.phone) {
        // Header edits correct the customer record (typo fixes stay in sync).
        await api.patch(`/customers/${cid}`, { name, phone: phone || null }, { floorId: TILES_FLOOR_ID });
        if (!current()) return null;
        setCustomerSnapshot({ name, phone });
      }

      const payload: any = {
        customer_id: cid,
        ...(!id || docType !== "tiles_quotation" || savingItemRevision > savedItemRevision.current ? { items: buildItems() } : {}),
        rooms: [],
        phone_snapshot: phone || null,
        reference_source: header.reference.trim() || null,
        attended_by: header.attendedBy.trim() || null,
        prepared_by: header.preparedBy.trim() || null,
        address_snapshot: address || null,
        doc_date: header.docDate.trim() || null,
        doc_number: header.docNumber.trim() || null,
        transportation_fee: transportationAmount ?? 0,
        ...(docType === "tiles_quotation" ? { transportation: {
          status: header.transportationStatus || null,
          amount: transportationAmount,
          note: header.transportationNote.trim(),
        } } : {}),
      };
      const referenceEdited = partnerEditVersion > partnerSavedVersion.current;
      if (referenceEdited) { payload.referrer_id = partner?.id || ""; payload.referrer_type = partner?.type || null; }
      if (!current()) return null;
      if (!id) {
        // Persist the stable create identity before POST, including when the
        // user taps an action before the next local-storage effect runs.
        if (accountId) {
          const draft = localSnapshotRef.current;
          await writeTileDraft({ ...draft, customerId: cid, customerSnapshot: { name, phone },
            header: reusedCustomer ? { ...draft.header, customerName: name, phone, address: draft.header.address || address } : draft.header,
          }, draftEpoch.current);
        }
        if (!current()) return null;
        const created = await api.post<{ id: string; number: string; updated_at?: string; status?: string; doc_type?: string; create_replayed?: boolean; create_original_updated_at?: string }>("/quotations", { ...payload, doc_type: docType, client_draft_id: clientDraftIdRef.current }, { floorId: TILES_FLOOR_ID });
        if (!current()) return null;
        if (created.create_replayed && (!created.create_original_updated_at || created.updated_at !== created.create_original_updated_at || created.status !== "draft" || created.doc_type !== docType)) {
          // Another session may have edited, converted or ordered this draft
          // while its original response was lost. Never overwrite that state.
          const recovered = { ...localSnapshotRef.current, documentId: created.id, number: created.number, serverSavedAt: created.create_original_updated_at || null };
          if (accountId) await writeTileDraft(recovered, draftEpoch.current);
          if (!current()) return null;
          setRecoveryDraft(recovered); setSaveState("local");
          toast.show("The saved document changed while the response was interrupted. Your draft is preserved for recovery.");
          return null;
        }
        id = created.id;
        persistedIdRef.current = created.id;
        serverSavedAtRef.current = created.updated_at || null;
        createdDocumentRef.current = { id: created.id, docType };
        createdDraftDocumentId.current = created.id;
        setDocId(created.id);
        setDocNumberServer(created.number);
        // Persist the assigned ID before the optional reference patch. A
        // reload following that secondary failure must update this same draft.
        if (accountId) await writeTileDraft({ ...localSnapshotRef.current, documentId: created.id, number: created.number, serverSavedAt: serverSavedAtRef.current }, draftEpoch.current);
        if (!current()) return null;
        if (docType === "tiles_quotation" && !header.docNumber.trim()) {
          setHeader((cur) => ({ ...cur, docNumber: created.number }));
        }
        // POST may replay a prior committed create after a lost response.
        // Apply this captured payload before declaring either case saved.
        {
          const fresh = await api.patch<any>(`/quotations/${id}`, { ...payload, silent: true, expected_updated_at: created.updated_at }, { floorId: TILES_FLOOR_ID });
          if (!current()) return null;
          serverSavedAtRef.current = fresh?.updated_at || serverSavedAtRef.current;
          setServerTotals(fresh ? readTileTotals(fresh) : null);
        }
      } else {
        const fresh = await api.patch<any>(`/quotations/${id}`, { ...payload, silent, expected_updated_at: serverSavedAtRef.current || undefined, reason: silent ? undefined : "Saved from tiles builder" }, { floorId: TILES_FLOOR_ID });
        if (!current()) return null;
        serverSavedAtRef.current = fresh.updated_at || null;
        setServerTotals(readTileTotals(fresh));
      }
      if (payload.items) savedItemRevision.current = savingItemRevision;
      if (referenceEdited) partnerSavedVersion.current = partnerEditVersion;
      if (editRevisionRef.current === savingRevision) {
        dirtyRef.current = false;
        if (accountId) {
          await removeTileDraft(accountId, docType, draftRouteId);
          if (id !== routeId) await removeTileDraft(accountId, docType, id);
        }
      } else if (accountId) {
        await writeTileDraft({ ...localSnapshotRef.current, documentId: id, serverSavedAt: serverSavedAtRef.current }, draftEpoch.current);
      }
      if (!current()) return null;
      // User input can advance during local cleanup, too. Re-store that newer
      // snapshot before reporting the acknowledged revision.
      if (editRevisionRef.current !== savingRevision && accountId) {
        dirtyRef.current = true;
        await writeTileDraft({ ...localSnapshotRef.current, documentId: id, serverSavedAt: serverSavedAtRef.current }, draftEpoch.current);
        if (!current()) return null;
      }
      setSaveState(editRevisionRef.current === savingRevision && !dirtyRef.current ? "saved" : "local");
      if (!mutations.isDeleting(documentScope) && !routeId && createdDocumentRef.current?.id === id) router.setParams({ id });
      return id;
      } catch (e: any) {
        if (!current()) return null;
        setSaveState("error");
        if (e?.status === 409 && id) setRecoveryDraft({ ...localSnapshotRef.current, documentId: id, serverSavedAt: serverSavedAtRef.current });
        if (!silent) toast.error(e?.detail || "Save failed. Your draft is kept on this device.");
        return null;
      }
    };
    return mutations.save(documentScope, run);
  }, [header, partner, partnerEditVersion, customerId, customerSnapshot, docId, docType, buildItems, router, rows, loading, localReady, recoveryDraft, restoreError, documentScope, documentGeneration, routeId, draftRouteId, accountId, mutations]);
  persistRef.current = () => persist({ silent: true });

  // Autosave: create the document on the first meaningful edit, then silently
  // persist every subsequent edit. A new Tiles document used to wait for an
  // explicit workflow/PDF action before it acquired an id, which made the
  // Save-free editor lose a first draft if the tab was closed early.
  useEffect(() => {
    if (customerLookupActive || loading || !localReady || recoveryDraft || restoreError || (routeId && docId !== routeId) || !dirtyRef.current || !header.customerName.trim() || mutations.isDeleting(documentScope)) return;
    const timer = setTimeout(() => { void persistRef.current(); }, 400);
    return () => clearTimeout(timer);
  }, [header, partner, partnerEditVersion, rows, docId, loading, localReady, recoveryDraft, restoreError, routeId, customerLookupActive, finishRevision, documentScope, mutations]);

  const documentForExport = useCallback(() => {
    if (docType === "tiles_quotation" && docId && (!routeId || routeId === docId) && !dirtyRef.current
      && localReady && !loading && !restoreError && !recoveryDraft && !pendingFinishes.current.size) return Promise.resolve(docId);
    return persist({ silent: false });
  }, [docType, docId, routeId, localReady, loading, restoreError, recoveryDraft, persist]);

  const generatePdf = useCallback(async () => {
    if (busy) return;
    if (docType === "tiles_selection" && rowsWithMedia.some((row) => row.productId && !row.image?.trim())) {
      toast.error("Every selected tile needs a product image before generating the PDF.");
      return;
    }
    setBusy("pdf");
    try {
      const id = await documentForExport();
      if (!id) return;
      await downloadApiFile(`/quotations/${id}/pdf`, tileExportFilename(header.customerName, header.docDate, "pdf"), "PDF", TILES_FLOOR_ID);
    } finally {
      setBusy(null);
    }
  }, [busy, documentForExport, header.customerName, header.docDate, rowsWithMedia, docType]);

  const generateExcel = useCallback(async () => {
    if (busy || docType !== "tiles_quotation") return;
    setBusy("excel");
    try {
      const id = await documentForExport();
      if (!id) return;
      await downloadApiFile(`/quotations/${id}/xlsx`, tileExportFilename(header.customerName, header.docDate, "xlsx"), "Excel", TILES_FLOOR_ID);
    } finally { setBusy(null); }
  }, [busy, docType, documentForExport, header.customerName, header.docDate]);

  const prepareWhatsApp = useCallback(async () => {
    if (busy) return;
    setBusy("whatsapp"); setWorkflowError(null);
    try {
      const id = await documentForExport();
      if (!id) return;
      setWhatsappDraft(await prepareQuotationWhatsAppDraft(id, TILES_FLOOR_ID));
    } catch (error: any) {
      const message = error?.detail || "Could not prepare the PDF for sharing.";
      setWorkflowError(message); toast.error(message);
    } finally { setBusy(null); }
  }, [busy, documentForExport]);

  const [markSentOpen, setMarkSentOpen] = useState(false);
  const [markSentError, setMarkSentError] = useState<string | null>(null);
  const markingSent = useRef(false);
  const markSent = async (followupDays: number) => {
    if (busy || markingSent.current || !docId || docType !== "tiles_quotation" || status !== "draft") return;
    markingSent.current = true;
    setBusy("mark-sent");
    setMarkSentError(null);
    const current = () => mountedRef.current && documentGenerationRef.current === documentGeneration;
    try {
      const id = dirtyRef.current ? await persist({ silent: false }) : docId;
      if (!current()) return;
      if (!id) {
        setMarkSentError("Save the quotation before marking it as sent.");
        return;
      }
      const saved = await api.post<{ status: string; updated_at: string }>(`/quotations/${id}/mark-sent`, {
        expected_updated_at: serverSavedAtRef.current, followup_days: followupDays,
      }, { floorId: TILES_FLOOR_ID });
      if (!current()) return;
      serverSavedAtRef.current = saved.updated_at;
      setStatus(saved.status);
      setMarkSentOpen(false);
    } catch (error: any) {
      if (current()) setMarkSentError(typeof error?.detail === "string" ? error.detail : "Could not mark the quotation as sent. Try again.");
    } finally {
      markingSent.current = false;
      if (mountedRef.current) setBusy(currentBusy => currentBusy === "mark-sent" ? null : currentBusy);
    }
  };

  const reloadSentStatus = async () => {
    if (!docId || docType !== "tiles_quotation") return;
    const existingVersion = serverSavedAtRef.current;
    if (dirtyRef.current || whatsappDraft?.expected_updated_at !== existingVersion) return;
    try {
      const latest = await api.get<{ status: string; updated_at: string }>(`/quotations/${docId}?view=editor`, { floorId: TILES_FLOOR_ID });
      if (mountedRef.current && documentGenerationRef.current === documentGeneration
        && serverSavedAtRef.current === existingVersion && !dirtyRef.current && latest.status === "sent") {
        serverSavedAtRef.current = latest.updated_at;
        setStatus("sent");
      }
    } catch {
      // The delivery receipt remains available even if a detail refresh fails.
    }
  };

  const placeOrder = useCallback(async () => {
    if (busy) return;
    setBusy("order");
    const id = await persist({ silent: false });
    setBusy(null);
    if (!id) return;
    if (!buildItems().length) {
      toast.show("Add at least one product first");
      return;
    }
    if (!canPlaceOrder(docType, status)) {
      toast.show("This quotation already has an order");
      return;
    }
    router.push(`/(admin)/tiles/place-order/${id}` as any);
  }, [busy, persist, buildItems, router, docType, status]);

  const workflowAction = nextTilesAction(docType, status);

  const runWorkflowAction = useCallback(async () => {
    const action = nextTilesAction(docType, status);
    if (!action) return;
    if (busy) return;
    setWorkflowError(null);
    setBusy("workflow");
    try {
      if (action.kind === "move_to_quotation") {
        const id = await persist({ silent: false });
        if (!id) return;
      const updated = await api.post<{ id: string; doc_type: string; status: string }>(`/quotations/${id}/move-to-quotation`, undefined, { floorId: TILES_FLOOR_ID });
        toast.success("Moved to Quotation");
        // Move-to-Quotation changes doc_type; the route file (selection.tsx
        // vs quotation.tsx) is what picks Selection vs Quotation paper, so
        // navigate to the sibling route for the same id.
        router.replace(`/(admin)/tiles/quotation?id=${updated.id}` as any);
        return;
      }
    } catch (e: any) {
      const message = e?.detail || e?.message || "Couldn't update the workflow stage";
      setWorkflowError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  }, [busy, docType, status, persist, router]);

  const deleteDocument = useCallback(async () => {
    if (busy || loading || (routeId && docId !== routeId)) return false;
    const targetId = persistedIdRef.current || docId;
    const targetDraftId = clientDraftIdRef.current;
    const current = () => mountedRef.current && documentScopeRef.current === documentScope && documentGenerationRef.current === documentGeneration;
    setBusy("delete");
    return mutations.remove(documentScope, async () => {
      try {
        if (!mountedRef.current || activeAccountId.current !== accountId) return false;
        const id = targetId || (current() ? persistedIdRef.current : null);
        if (id) await api.delete(`/quotations/${encodeURIComponent(id)}`, { floorId: TILES_FLOOR_ID });
        else await api.delete(`/quotations/client-draft/${targetDraftId}?doc_type=${docType}`, { floorId: TILES_FLOOR_ID });
        if (accountId) {
          if (current() || draftRouteId) await removeTileDraft(accountId, docType, draftRouteId).catch(() => {});
          if (id && id !== routeId) await removeTileDraft(accountId, docType, id).catch(() => {});
        }
        if (!current()) return true;
        dirtyRef.current = false;
        toast.success(docType === "tiles_selection" ? "Selection deleted" : "Quotation deleted");
        router.replace("/(admin)/tiles" as any);
        return true;
      } catch (e: any) {
        if (current()) toast.error(e?.detail || "Document could not be deleted");
        return false;
      } finally { if (current()) setBusy(null); }
    });
  }, [docId, docType, busy, loading, router, accountId, routeId, draftRouteId, documentScope, documentGeneration, mutations]);

  const recoverDraft = useCallback(async () => {
    if (!recoveryDraft || busy) return;
    setBusy("recover");
    try {
      const fresh = await readTileDraft(accountId, docType, draftRouteId);
      if (!fresh) { setRecoveryDraft(null); return; }
      if (fresh.at !== recoveryDraft.at || fresh.documentId !== recoveryDraft.documentId) {
        setRecoveryDraft(fresh);
        toast.error("The saved draft changed. Review it and try again.");
        return;
      }
      let asCopy = false;
      if (recoveryDraft.documentId) {
        try {
          const server = await api.get<any>(`/quotations/${recoveryDraft.documentId}?view=editor`, { floorId: TILES_FLOOR_ID });
          asCopy = !tileDraftMatchesServer(recoveryDraft, server);
        } catch (error: any) { if (error?.status === 404) asCopy = true; else throw error; }
      }
      if (asCopy && routeId) {
        const copy = { ...recoveryDraft, routeId: null, documentId: null, number: null, serverSavedAt: null, clientDraftId: randomUUID(), rows: recoveryDraft.rows.map(row => ({ ...row, lineId: null })) };
        await writeTileDraft(copy, draftEpoch.current);
        await removeTileDraft(accountId, docType, routeId);
      } else applyLocalDraft(recoveryDraft, asCopy);
      setRecoveryDraft(null);
      if (asCopy) {
        setStatus("draft");
        router.replace(`/(admin)/tiles/${docType === "tiles_selection" ? "selection" : "quotation"}` as any);
        toast.show("Recovered as a new draft because the saved document changed.");
      }
    } catch (error: any) { toast.error(error?.detail || "Could not check the saved document. Your draft is preserved."); }
    finally { setBusy(null); }
  }, [recoveryDraft, busy, applyLocalDraft, router, docType, routeId, draftRouteId, accountId]);

  const pickCustomer = useCallback((customer: Customer, source?: TileCustomerSourceDetails) => {
    const phone = customer.phone || source?.phone || "";
    const address = source?.chosenAddress ?? (customer.address || source?.address || "");
    const reference = customer.referrer_name || source?.referrer_name || source?.reference_source || "";
    setCustomerId(customer.id);
    customerIdRef.current = customer.id;
    setCustomerSnapshot({ name: customer.name, phone });
    setLegacyPartnerLabel(reference);
    setPartner(customer.referrer_id && customer.referrer_type ? { id: customer.referrer_id, type: customer.referrer_type, name: customer.referrer_name || "", company: customer.referrer_company } : null);
    setHeader((cur) => ({ ...cur, customerName: customer.name, phone, address, reference }));
    markDirty();
  }, [markDirty]);

  const confirmCustomerReview = (source?: CustomerMatch) => {
    if (!customerReview || customerReview.generation !== documentGeneration || customerIdRef.current
      || customerReview.name !== header.customerName.trim() || customerReview.phone !== header.phone.trim()
      || customerIntentRef.current) return;
    customerIntentRef.current = { name: customerReview.name, phone: customerReview.phone,
      ...(source ? { source: { id: source.id, floor_id: source.floor_id } } : {}) };
    setCustomerReview(null);
    void persistRef.current();
  };

  // A follow-up gets its own local draft scope, so opening it cannot replace an
  // unrelated unsaved selection. Never overwrite a recovered or edited draft.
  useEffect(() => {
    if (!sourceFollowupId || routeId || !accountId || !localReady || recoveryDraft || restoreError || dirtyRef.current || seededFollowupRef.current === `${documentScope}:${followupAttempt}`) return;
    const token = `${documentScope}:${followupAttempt}`;
    seededFollowupRef.current = token;
    const revision = editRevisionRef.current;
    const controller = new AbortController();
    let alive = true;
    setFollowupError(null);
    type FollowupSource = { name?: string | null; phone?: string | null; address?: string | null; reference_source?: string | null; assigned_to_name?: string | null; referrer_id?: string | null; referrer_name?: string | null; referrer_type?: "architect" | "interior_designer" | null; referrer_company?: string | null };
    api.post<{ customer: Customer; source: FollowupSource }>("/quotations/customer-sources/reuse", { source_kind: "followup", source_id: sourceFollowupId }, { floorId: TILES_FLOOR_ID, signal: controller.signal })
      .then(({ customer, source }) => {
        if (!alive || documentScopeRef.current !== documentScope) return;
        if (editRevisionRef.current !== revision || dirtyRef.current) {
          setFollowupError("Your edits were preserved. Select the follow-up customer using Existing customer.");
          return;
        }
        const sourceHasPartner = Boolean(source?.referrer_id && source?.referrer_type);
        const legacyReference = followupLegacyReference(source);
        const merged = { ...customer, name: source?.name || customer.name, phone: source?.phone || customer.phone, address: source?.address || customer.address,
          referrer_id: sourceHasPartner ? source.referrer_id : customer.referrer_id, referrer_name: sourceHasPartner ? source.referrer_name : customer.referrer_name,
          referrer_type: sourceHasPartner ? source.referrer_type : customer.referrer_type, referrer_company: sourceHasPartner ? source.referrer_company : customer.referrer_company };
        pickCustomer(merged);
        if (sourceHasPartner || legacyReference) setPartnerEditVersion(version => version + 1);
        if (legacyReference) {
          // The source names a person but has no directory identity. Do not
          // silently attach an unrelated reference from the customer profile.
          setPartner(null);
          setLegacyPartnerLabel(legacyReference);
          setHeader(cur => ({ ...cur, reference: legacyReference }));
        }
        if (source?.assigned_to_name) setHeader(cur => ({ ...cur, attendedBy: source.assigned_to_name || "" }));
        if (source?.reference_source && !merged.referrer_id && !legacyReference) {
          setLegacyPartnerLabel(source.reference_source);
          setHeader(cur => ({ ...cur, reference: source.reference_source || "" }));
        }
      })
      .catch((error: any) => {
        if (alive && documentScopeRef.current === documentScope && !controller.signal.aborted) setFollowupError(error?.detail || "Could not load this follow-up. Try again.");
      });
    return () => { alive = false; controller.abort(); if (seededFollowupRef.current === token) seededFollowupRef.current = null; };
  }, [sourceFollowupId, routeId, accountId, localReady, recoveryDraft, restoreError, documentScope, followupAttempt, pickCustomer]);

  return {
    followupError, retryFollowup: () => setFollowupAttempt(value => value + 1),
    docId, docNumberServer, loading, restoreError, retryRestore: () => setRestoreAttempt((value) => value + 1), header, setHeaderField, setTransportationStatus, rows: rowsWithMedia,
    hasDraft: Boolean(docId || header.customerName || header.address || header.phone || rows.some(row => row.productId)),
    updateRow, addRow, removeRow, applyProduct, selectRowSize, selectRowFinish, loadRowSizes,
    customers, customerId, pickCustomer, setCustomerId, setCustomerLookupActive, partner, legacyPartnerLabel, referenceScope: documentScope,
    pickPartner: (value: ReferrerValue) => { setPartner(value); setLegacyPartnerLabel(""); setPartnerEditVersion(version => version + 1); markDirty(); },
    saveState, retrySave: () => persist({ silent: true, review: true }), busy, generatePdf, generateExcel, placeOrder, serverTotals, previewTotals,
    customerReview: customerReview?.generation === documentGeneration ? customerReview : null,
    cancelCustomerReview: () => setCustomerReview(null), confirmCustomerReview,
    recoveryDraft, recoverDraft,
    dismissRecovery: () => { setRecoveryDraft(null); if (accountId) void removeTileDraft(accountId, docType, draftRouteId); },
    whatsappDraft, closeWhatsApp: () => setWhatsappDraft(null), prepareWhatsApp, reloadSentStatus,
    markSentOpen, markSentError, markSent,
    openMarkSent: () => { setMarkSentError(null); setMarkSentOpen(true); },
    closeMarkSent: () => { if (!markingSent.current) setMarkSentOpen(false); },
    customerCompleted: Boolean(!loading && completionSnapshot?.completed && completionSnapshot.id === docId && completionSnapshot.customerId === customerId),
    status, stage: tilesStage(docType, status), workflowAction, runWorkflowAction, workflowError, deleteDocument,
    deleteIdentity: JSON.stringify([accountId, docType, routeId && routeId !== createdDraftDocumentId.current ? routeId : clientDraftIdRef.current]),
  };
}

// ---------------------------------------------------------------------------
// Small shared pieces
// ---------------------------------------------------------------------------
function CellInput({
  value, onChangeText, style, placeholder, red, bold, serif, multiline, testID, keyboardType, inputMode, editable, accessibilityLabel, align = "center",
}: {
  value: string; onChangeText: (t: string) => void;
  style?: any; placeholder?: string; red?: boolean; bold?: boolean; serif?: boolean;
  multiline?: boolean; testID?: string; keyboardType?: "phone-pad" | "decimal-pad"; inputMode?: "numeric";
  editable?: boolean; accessibilityLabel?: string; align?: "left" | "center" | "right";
}) {
  return (
    <TextInput
      keyboardType={keyboardType}
      inputMode={inputMode}
      editable={editable}
      accessibilityLabel={accessibilityLabel}
      value={value}
      onChangeText={onChangeText}
      placeholder={placeholder}
      placeholderTextColor="#777777"
      multiline={multiline}
      testID={testID}
      style={[
        cellStyles.input,
        { textAlign: align },
        serif ? { fontFamily: SERIF } : null,
        bold ? { fontWeight: "700" } : null,
        red ? { color: "#E00000" } : null,
        style,
      ]}
    />
  );
}

function TileSizeField({
  row, onChangeText, onSelect, onLoad, testID, mobile = false,
}: {
  row: TileRow; onChangeText: (value: string) => void; onSelect: (size: string) => void;
  onLoad: () => void; testID: string; mobile?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const sizes = row.availableSizes;
  useEffect(() => {
    if (row.productId && sizes === undefined) onLoad();
  }, [onLoad, row.productId, sizes]);

  // Unlinked/custom rows retain the legacy editable field. Once a catalog
  // product has been chosen, size is an attribute of that product and is
  // shown read-only unless the style has genuine alternate sizes.
  if (!row.productId) {
    return mobile
      ? <TextField label="Size" value={row.size} onChangeText={onChangeText} testID={testID} />
      : <CellInput value={row.size} onChangeText={onChangeText} bold testID={testID} />;
  }
  if (sizes === undefined) return <Text style={mobile ? mobileStyles.sizeLoading : sizeStyles.loading}>Loading…</Text>;
  if (sizes.length < 2) return <Text style={mobile ? mobileStyles.sizeValue : sizeStyles.value}>{row.size || "—"}</Text>;

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        style={mobile ? mobileStyles.sizeButton : sizeStyles.button}
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={`Change size. ${sizes.length} sizes available. Current size ${row.size || "not selected"}`}
      >
        <Text style={mobile ? mobileStyles.sizeButtonText : sizeStyles.buttonText} numberOfLines={mobile ? undefined : 1}>{row.size || "Choose size"}</Text>
        <Feather name="chevron-down" size={mobile ? 15 : 11} color={mobile ? colors.brand : "#444"} />
      </Pressable>
      <Overlay open={open} onClose={() => setOpen(false)} title="Choose tile size" subtitle={`${sizes.length} sizes available for this style`} width={360}>
        <View style={{ gap: spacing.sm }}>
          {sizes.map((size) => {
            const selected = size === row.size;
            return (
              <Pressable
                key={size}
                onPress={() => { setOpen(false); onSelect(size); }}
                style={[sizeStyles.option, selected && sizeStyles.optionSelected]}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                testID={`${testID}-${size}`}
              >
                <Text style={[sizeStyles.optionText, selected && sizeStyles.optionTextSelected]}>{size}</Text>
                {selected ? <Feather name="check" size={16} color={colors.onBrand} /> : null}
              </Pressable>
            );
          })}
        </View>
      </Overlay>
    </>
  );
}

function TileFinishField({ row, onSelect, testID, mobile = false }: {
  row: TileRow; onSelect: (id: string) => Promise<boolean>; testID: string; mobile?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState<{ id: string; finish: string } | null>(null);
  const attempt = useRef(0);
  useEffect(() => { attempt.current++; setPending(null); }, [row.productId]);
  const variants = row.finishVariants || [];
  if (!row.productId || variants.length < 2) return row.finish ? <>
    {mobile ? <Text style={type.label}>Finish</Text> : null}
    <Text style={mobile ? mobileStyles.sizeValue : sizeStyles.value}>{row.finish}</Text>
  </> : null;
  const selectedId = pending?.id || row.productId;
  const finish = pending?.finish || row.finish || "Choose finish";
  return <>
    {mobile ? <Text style={type.label}>Finish</Text> : null}
    <Pressable onPress={() => setOpen(true)} style={mobile ? mobileStyles.sizeButton : sizeStyles.button}
      testID={testID} accessibilityRole="button" accessibilityLabel={`Change finish. Current finish ${finish}`}>
      <Text style={mobile ? mobileStyles.sizeButtonText : sizeStyles.buttonText} numberOfLines={mobile ? undefined : 1}>{finish}</Text>
      <Feather name="chevron-down" size={mobile ? 15 : 11} color={mobile ? colors.brand : "#444"} />
    </Pressable>
    {pending ? <Text accessibilityLiveRegion="polite" style={sizeStyles.loading}>Updating rate…</Text> : null}
    <Overlay open={open} onClose={() => setOpen(false)} title="Choose tile finish" subtitle={`${variants.length} finishes available for this size`} width={360}>
      <View style={{ gap: spacing.sm }}>
        {variants.map(variant => {
          const selected = variant.id === selectedId;
          const ambiguous = variants.some(other => other.id !== variant.id && other.finish === variant.finish);
          return <Pressable key={variant.id} accessibilityRole="button" accessibilityState={{ selected }}
            testID={`${testID}-${variant.id}`} style={[sizeStyles.option, selected && sizeStyles.optionSelected]}
            onPress={() => {
              setOpen(false);
              if (selected) return;
              const current = ++attempt.current;
              setPending(variant);
              void onSelect(variant.id).then(() => { if (attempt.current === current) setPending(null); });
            }}>
            <Text style={[sizeStyles.optionText, selected && sizeStyles.optionTextSelected]}>{ambiguous ? `${variant.finish} · ${variant.sku}` : variant.finish}</Text>
            {selected ? <Feather name="check" size={16} color={colors.onBrand} /> : null}
          </Pressable>;
        })}
      </View>
    </Overlay>
  </>;
}

const sizeStyles = StyleSheet.create({
  loading: { fontSize: 10, color: "#666", textAlign: "center" },
  value: { fontSize: 12, color: "#111", textAlign: "center" },
  button: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 2, maxWidth: "100%", minHeight: 44, paddingVertical: 3 },
  buttonText: { flexShrink: 1, fontSize: 11, color: "#111", fontWeight: "700", textAlign: "center" },
  option: { minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: spacing.md, borderRadius: radius.md, backgroundColor: colors.surfaceSecondary },
  optionSelected: { backgroundColor: colors.brand },
  optionText: { fontSize: 14, fontWeight: "600", color: colors.onSurface },
  optionTextSelected: { color: colors.onBrand },
});

const cellStyles = StyleSheet.create({
  input: {
    // Each input owns its own column. RN Web otherwise lets an intrinsic
    // input paint into adjacent columns, making taps focus the wrong field.
    width: "100%", minWidth: 0, alignSelf: "stretch",
    fontSize: 12.5, color: "#111", paddingVertical: 2, paddingHorizontal: 3,
    ...(Platform.OS === "web" ? { outlineStyle: "none" } as any : {}),
  },
});

const customerNameStyles = StyleSheet.create({
  field: { minWidth: 0, zIndex: 400 },
  inline: { flexDirection: "row", alignItems: "flex-end", gap: spacing.s8 },
  wrap: { flexWrap: "wrap" },
  name: { flex: 1, minWidth: 0, gap: spacing.xs },
  compactName: { minWidth: 144 },
  input: { minHeight: 44, textAlign: "center" },
});

function CustomerNameField({
  value, onChangeText, customerId, onPickCustomer, onLookupActive, inputStyle, testID, paper,
}: {
  value: string; onChangeText: (t: string) => void;
  customers: Customer[]; customerId: string | null;
  onPickCustomer: (customer: Customer, source?: TileCustomerSourceDetails) => void;
  onLookupActive: (active: boolean, owner: object) => void;
  inputStyle?: any; testID?: string; paper?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const [addressFor, setAddressFor] = useState<Customer | null>(null);
  const addressOwner = useRef<object>({}).current;
  const choosingAddress = Boolean(addressFor);
  useEffect(() => {
    if (!choosingAddress) return;
    onLookupActive(true, addressOwner);
    return () => onLookupActive(false, addressOwner);
  }, [choosingAddress, onLookupActive, addressOwner]);
  const lookupOwner = useRef<object>({}).current;
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelBlur = useCallback(() => {
    if (blurTimer.current !== null) clearTimeout(blurTimer.current);
    blurTimer.current = null;
  }, []);
  useEffect(() => () => {
    cancelBlur();
    onLookupActive(false, lookupOwner);
  }, [cancelBlur, lookupOwner, onLookupActive]);
  const { staff } = useAuth();
  const [results, setResults] = useState<{ scope: object; rows: Customer[] } | null>(null);
  const [searching, setSearching] = useState(false);
  const [lookupError, setLookupError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const query = value.trim();
  const lookupKey = JSON.stringify([staff?.id, query, focused]);
  const lookupRef = useRef({ key: lookupKey });
  if (lookupRef.current.key !== lookupKey) lookupRef.current = { key: lookupKey };
  const generation = lookupRef.current;
  useEffect(() => {
    setResults(null); setLookupError(false); setSearching(false);
    if (!focused || query.length < 2) return;
    const controller = new AbortController();
    setSearching(true);
    const timer = setTimeout(() => {
      void api.get<Customer[]>(`/customers?tile_lookup=true&search=${encodeURIComponent(query)}&limit=20`, { floorId: TILES_FLOOR_ID, signal: controller.signal }).then(rows => {
        if (!controller.signal.aborted && lookupRef.current === generation) setResults({ scope: generation, rows });
      }).catch(() => {
        if (!controller.signal.aborted && lookupRef.current === generation) setLookupError(true);
      }).finally(() => {
        if (!controller.signal.aborted && lookupRef.current === generation) setSearching(false);
      });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, focused, generation, attempt]);
  const matches = query.length >= 2 && results?.scope === generation ? results.rows : [];
  const exactPicked = customerId && matches.length === 1 && matches[0].id === customerId;
  const show = focused && query.length >= 2 && !exactPicked;
  const existingCustomer = <View><ExistingTileCustomer onPick={onPickCustomer} onLookupActive={onLookupActive} /></View>;
  return (
    <View style={customerNameStyles.field}>
      <View style={[customerNameStyles.inline, !paper && customerNameStyles.wrap]}>
        {paper ? existingCustomer : null}
        <View style={[customerNameStyles.name, !paper && customerNameStyles.compactName]}>
          <Text style={paper ? metaStyles.label : type.label}>
            {paper ? "CUSTOMER NAME" : "Customer name"}
          </Text>
          <TextInput
            value={value}
            onChangeText={onChangeText}
            onFocus={() => { cancelBlur(); setFocused(true); onLookupActive(true, lookupOwner); }}
            onBlur={() => { cancelBlur(); blurTimer.current = setTimeout(() => { blurTimer.current = null; setFocused(false); onLookupActive(false, lookupOwner); }, 180); }}
            accessibilityLabel="Customer name"
            placeholder="Name"
            placeholderTextColor={colors.onSurfaceSecondary}
            testID={testID}
            style={[cellStyles.input, customerNameStyles.input, inputStyle, !paper && { textAlign: "left" }]}
          />
        </View>
        {!paper ? existingCustomer : null}
      </View>
      {addressFor ? <QuotationCustomerAddress customer={addressFor} floorId={TILES_FLOOR_ID}
        onClose={() => setAddressFor(null)}
        onApply={customer => { onPickCustomer(customer, { chosenAddress: customer.address || "" }); setAddressFor(null); }} /> : null}
      {show ? (
        <View style={suggestStyles.panel}>
          {searching ? <Text role="status" style={suggestStyles.hint}>Finding customers…</Text> : null}
          {lookupError ? <Button label="Retry customer search" variant="secondary" onPress={() => setAttempt(n => n + 1)} /> : null}
          <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 240 }}>
          {matches.map((c) => (
            <Pressable
              key={c.id}
              accessibilityRole="button"
              accessibilityLabel={`Use ${c.name}, ${formatDepartmentPhone(c.phone, TILES_FLOOR_ID) || "no phone"}, ${c.address || "no address"}`}
              testID={`tiles-customer-option-${c.id}`}
              // Both handlers on purpose: onPressIn beats the TextInput's
              // delayed blur-hide for real pointers, while web click events
              // (keyboard, assistive tech, automation) arrive as onPress.
              // Only onPress selects a profile.
              onPressIn={cancelBlur}
              onPress={() => { cancelBlur(); setAddressFor(c); setFocused(false); onLookupActive(true, addressOwner); }}
              style={({ hovered }: any) => [suggestStyles.row, hovered && { backgroundColor: colors.brandTint }]}
            >
              <Text style={suggestStyles.name}>{c.name}</Text>
              <Text style={suggestStyles.phone}>{[formatDepartmentPhone(c.phone, TILES_FLOOR_ID), c.address].filter(Boolean).join(" · ") || "No contact details saved"}</Text>
            </Pressable>
          ))}
          </ScrollView>
          {!searching && !lookupError && !matches.length ? <Text style={suggestStyles.hint}>No matching customers. Keep typing to create a new customer.</Text> : null}
          <Text style={suggestStyles.hint}>Pick to reuse an existing customer — or keep typing; changes save automatically.</Text>
        </View>
      ) : null}
    </View>
  );
}

const suggestStyles = StyleSheet.create({
  panel: {
    marginTop: 8,
    backgroundColor: colors.surface, borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    zIndex: 100, overflow: "hidden",
    ...(Platform.OS === "web" ? { boxShadow: "0 10px 28px rgba(0,0,0,0.18)" } as any : {}),
  },
  row: { minHeight: 48, paddingHorizontal: 12, paddingVertical: 10, gap: 4 },
  name: { fontSize: 16, fontWeight: "600", color: colors.onSurface, flexShrink: 1 },
  phone: { fontSize: 14, color: colors.onSurfaceSecondary, fontVariant: ["tabular-nums"] },
  hint: {
    fontSize: 10, color: colors.onSurfaceMuted, paddingHorizontal: 10, paddingVertical: 5,
    borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.divider,
  },
});

function ProductCell({
  row, onOpenPicker, onChangeName, bold, testID,
}: {
  row: TileRow; onOpenPicker: () => void; onChangeName: (t: string) => void; bold?: boolean; testID?: string;
}) {
  if (!row.productId) {
    return (
      <Pressable accessibilityRole="button" accessibilityLabel="Select a product" onPress={onOpenPicker} style={productStyles.pickTarget} testID={testID}>
        <Feather name="search" size={13} color="#555" />
        <Text style={productStyles.pickLabel}>Select product…</Text>
      </Pressable>
    );
  }
  return (
    <View style={{ flex: 1, alignSelf: "stretch", justifyContent: "center" }}>
      <CellInput value={tileProductName(row.name, row.size)} onChangeText={onChangeName} bold={bold} multiline testID={testID ? `${testID}-name` : undefined} />
      <Pressable accessibilityRole="button" accessibilityLabel={`Change product from ${row.name}`} onPress={onOpenPicker} hitSlop={8} style={productStyles.swapBtn} testID={testID ? `${testID}-swap` : undefined}>
        <Feather name="refresh-cw" size={11} color="#666" />
      </Pressable>
    </View>
  );
}

const productStyles = StyleSheet.create({
  pickTarget: {
    flex: 1, alignSelf: "stretch", alignItems: "center", justifyContent: "center",
    flexDirection: "row", gap: 6,
  },
  pickLabel: { fontSize: 12, color: "#555", fontStyle: "italic" },
  swapBtn: {
    position: "absolute", right: 2, bottom: 2, width: 28, height: 28,
    alignItems: "center", justifyContent: "center", borderRadius: 14,
    backgroundColor: "rgba(255,255,255,0.65)",
  },
});

function RowSideControls({
  isLast, canAdd, onAdd, onRemove, showRemove,
}: {
  isLast: boolean; canAdd: boolean; onAdd: () => void; onRemove: () => void; showRemove: boolean;
}) {
  return (
    <View style={sideStyles.wrap}>
      {/*
        Add/remove sit 8px apart in a 40px rail. Their hitSlop is deliberately
        asymmetric rather than a uniform ~44px pad on both: expanding evenly
        would make the two tap zones overlap in the gap between them, which
        turns "reach for add, land on remove" from a risk into a certainty.
        Each button's hitSlop is generous on the sides that face empty space
        and small on the side that faces the other button.
      */}
      {isLast && canAdd ? (
        <Pressable
          onPress={onAdd}
          style={sideStyles.addBtn}
          hitSlop={{ top: 12, left: 0, right: 8, bottom: 3 }}
          testID="tiles-add-row"
          accessibilityRole="button"
          accessibilityLabel="Add product row"
        >
          <Feather name="plus" size={16} color="#fff" />
        </Pressable>
      ) : null}
      {showRemove ? (
        <Pressable
          onPress={onRemove}
          style={sideStyles.removeBtn}
          hitSlop={{ top: 3, left: 0, right: 10, bottom: 14 }}
          testID="tiles-remove-row"
          accessibilityRole="button"
          accessibilityLabel="Remove row"
        >
          <Feather name="x" size={12} color="#8A3333" />
        </Pressable>
      ) : null}
    </View>
  );
}

const sideStyles = StyleSheet.create({
  wrap: {
    position: "absolute", right: -44, top: 0, bottom: 0,
    alignItems: "center", justifyContent: "center", gap: 8, width: 40,
  },
  addBtn: {
    width: 30, height: 30, borderRadius: 15, backgroundColor: colors.brand,
    alignItems: "center", justifyContent: "center",
    ...(Platform.OS === "web" ? { boxShadow: "0 3px 10px rgba(0,0,0,0.25)" } as any : {}),
  },
  removeBtn: {
    width: 24, height: 24, borderRadius: 12, backgroundColor: "#F6E3E3",
    alignItems: "center", justifyContent: "center",
  },
});

// ---------------------------------------------------------------------------
// Shared page-1 building blocks — identical on Selection & Quotation, and
// mirror backend/pdf_tiles.py's _meta_grid / _brand_terms_signature_block /
// _price_summary_table so the on-screen replica and the generated PDF never
// drift apart. Both papers now render the SAME layout the business supplied
// (logo+title header, 4x2 form grid, brand partners, 12 terms, signature),
// then a PRODUCT DETAILS grid that grows without a row cap — the PDF
// auto-paginates once it overflows a page.
// ---------------------------------------------------------------------------
const BRAND_PARTNERS: [string, string][][] = [
  [["GROHE", "Pure Freude an Wasser"], ["hansgrohe", "Life is Waterful"], ["VitrA", "Design Meets Life"], ["NEXION", "The Surface Experience"], ["QUTONE", "Let's Build Together"]],
  [["DIMORE", "Reflection of Your Style"], ["Oyster", "Indulge in Luxury"], ["GEBERIT", "Engineered for Hygiene"], ["MCM ITTIMI", "Innovation into Inspiration"], ["VERANTES LIVING", "Kitchens & Wardrobes"], ["IMPORTED FURNITURE", "Crafted Beyond Borders"]],
];

const TILES_TERMS = [
  "Prices quoted are based on the current NET prices at the time of selection.",
  "Prices are subject to revision by any brand without prior notice.",
  "100% advance payment is required to confirm orders.",
  "Freight and unloading charges will be applicable as per actuals.",
  "Delivery timelines are subject to the manufacturer's schedule.",
  "Rates are valid for 5 days, unless stated otherwise in writing.",
  "Above rates are inclusive of GST @18%, unless stated otherwise.",
  "All orders and deliveries are subject to material availability.",
  "Prices are subject to change in case of changes in government levy.",
  "Cheques should be written in favour of Buildcon House.",
  "On confirmation of purchase order, material will be delivered within 15 days.",
  "Labour cost is extra and not included in this quotation.",
];
const QUOTED_FREIGHT_TERMS = "Freight follows the quoted transportation terms. Unloading charges are as per actuals.";

function SectionHeader({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end", marginTop: 22 }}>
      <BuildConLogo height={40} />
      <View style={{ alignItems: "flex-end" }}>
        <Text style={sectionStyles.headerTitle}>{title}</Text>
        <Text style={sectionStyles.headerSub}>{subtitle}</Text>
      </View>
    </View>
  );
}

function StaffNameFields({ doc }: { doc: ReturnType<typeof useTilesDoc> }) {
  const [names, setNames] = useState<{ id: string; full_name: string }[]>([]);
  const [target, setTarget] = useState<"attendedBy" | "preparedBy" | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const pickerOpen = target !== null;
  useEffect(() => {
    if (!pickerOpen) return;
    const controller = new AbortController();
    setError(false); setLoading(true);
    void api.get<{ id: string; full_name: string }[]>("/quotations/staff-names", { floorId: TILES_FLOOR_ID, signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) setNames(value); })
      .catch(() => { if (!controller.signal.aborted) setError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [pickerOpen, retry]);
  return <View style={{ gap: spacing.sm }}>
    {([ ["attendedBy", "Attended by"], ["preparedBy", "Prepared by"] ] as const).map(([field, label]) =>
      <View key={field} style={{ flexDirection: "row", alignItems: "flex-end", gap: spacing.sm }}>
        <TextField label={label} value={doc.header[field]} containerStyle={{ flex: 1, minWidth: 0 }}
          onChangeText={(value: string) => doc.setHeaderField(field, value)} />
        <Pressable accessibilityRole="button" accessibilityLabel={`Choose ${label.toLowerCase()}`}
          onPress={() => setTarget(field)} style={mobileStyles.menuTrigger}>
          <Feather name="users" size={17} color={colors.onSurface} />
        </Pressable>
      </View>)}
    <Overlay open={pickerOpen} title={target === "attendedBy" ? "Choose who attended" : "Choose who prepared"} onClose={() => setTarget(null)}>
      {loading ? <ActivityIndicator /> : error ? <Button label="Retry staff list" onPress={() => setRetry(value => value + 1)} /> :
        names.length ? names.map(person => <Button key={person.id} label={person.full_name} variant="secondary"
          onPress={() => { if (target) doc.setHeaderField(target, person.full_name); setTarget(null); }} />) : <Text style={type.caption}>No staff listed.</Text>}
    </Overlay>
  </View>;
}

function MetaGrid({ doc }: { doc: ReturnType<typeof useTilesDoc> }) {
  const row2 = [
    { label: "ADDRESS", value: doc.header.address, onChange: (t: string) => doc.setHeaderField("address", t) },
  ];
  return (
    <View style={metaStyles.grid}>
      {!doc.partner && doc.legacyPartnerLabel ? <Text style={type.caption}>Recorded reference: {documentReferenceText(doc.legacyPartnerLabel)}</Text> : null}
      <View style={{ marginBottom: 20 }}><ReferrerField key={doc.referenceScope} label="Architect / interior designer" floorId={TILES_FLOOR_ID} value={doc.partner} onChange={doc.pickPartner} showCode={false} /></View>
      <View style={metaStyles.row}>
        <View style={[metaStyles.cell, metaStyles.customerCell]}>
          <CustomerNameField
            value={doc.header.customerName}
            onChangeText={(t) => doc.setHeaderField("customerName", t)}
            customers={doc.customers}
            customerId={doc.customerId}
            onPickCustomer={doc.pickCustomer}
            onLookupActive={doc.setCustomerLookupActive}
            inputStyle={metaStyles.detailInput}
            paper
            testID="tiles-customer-name"
          />
        </View>
        <View style={metaStyles.cell}>
          <Text style={metaStyles.label}>CONTACT NO.</Text>
          <CellInput keyboardType="phone-pad" value={doc.header.phone} onChangeText={(t) => doc.setHeaderField("phone", t)} style={metaStyles.detailInput} testID="tiles-phone" />
        </View>
        <View style={metaStyles.cell}>
          <Text style={metaStyles.label}>SELECTION / QUOTATION DATE</Text>
          <CellInput value={doc.header.docDate} onChangeText={(t) => doc.setHeaderField("docDate", t)} style={metaStyles.detailInput} testID="tiles-date" />
        </View>
        <View style={metaStyles.cell}>
          <Text style={metaStyles.label}>QUOTATION NO.</Text>
          <CellInput value={doc.header.docNumber} onChangeText={(t) => doc.setHeaderField("docNumber", t)} style={metaStyles.detailInput} testID="tiles-doc-number" />
        </View>
      </View>
      <View style={[metaStyles.row, metaStyles.rowSpacing]}>
        {row2.map((f) => (
          <View key={f.label} style={metaStyles.cell}>
            <Text style={metaStyles.label}>{f.label}</Text>
            <CellInput value={f.value} onChangeText={f.onChange} style={metaStyles.value} testID={`tiles-meta-${f.label}`} />
          </View>
        ))}
      </View>
      <StaffNameFields doc={doc} />
    </View>
  );
}

function BrandPartnersGrid() {
  return (
    <View style={{ marginTop: 4 }}>
      {BRAND_PARTNERS.map((row, ri) => (
        <View key={ri} style={{ flexDirection: "row" }}>
          {row.map(([name, tagline]) => (
            <View key={name} style={brandStyles.cell}>
              <Text style={brandStyles.name}>{name}</Text>
              <Text style={brandStyles.tagline}>{tagline}</Text>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

function TermsAndSignatureBlock({ hasTransportTerms = false }: { hasTransportTerms?: boolean }) {
  return (
    <View style={{ marginTop: 14 }}>
      <Text style={sectionStyles.title}>OUR BRAND PARTNERS</Text>
      <BrandPartnersGrid />
      <Text style={[sectionStyles.title, { marginTop: 14 }]}>TERMS &amp; CONDITIONS</Text>
      <View style={{ marginTop: 4, gap: 2 }}>
        {TILES_TERMS.map((term, i) => (
          <Text key={i} style={sectionStyles.term}>{i + 1}. {hasTransportTerms && i === 3 ? QUOTED_FREIGHT_TERMS : term}</Text>
        ))}
      </View>
      <Text style={sectionStyles.contact}>
        For general enquiries: <Text style={{ fontWeight: "700" }}>M: +91 99099 06652</Text>  |  <Text style={{ fontWeight: "700" }}>Email: buildconhouse10@gmail.com</Text>
      </Text>
      <View style={sectionStyles.signature}>
        <Text style={sectionStyles.sigNote}>I/We have reviewed and agree to the terms and conditions mentioned in this quotation.</Text>
        <Text style={sectionStyles.sigLabel}>CUSTOMER SIGNATURE &amp; DATE</Text>
      </View>
    </View>
  );
}

function isBagPackaging(row: TileRow) {
  return !row.packagingUnit || /^bags?$/i.test(row.packagingUnit);
}

function quoteTypeSummary(rows: TileRow[]) {
  let tilesSubtotal = 0;
  let chemicalsSubtotal = 0;
  let boxes = 0;
  let bags = 0;
  let packages = 0;
  let hasBagPackaging = false;
  let weight = 0;
  let hasTiles = false;
  let hasChemicals = false;
  for (const row of rows) {
    if (!row.productId) continue;
    const qty = num(row.totalBox);
    const gross = row.quantityUnit === "Bag" || row.totalEdited ? resolvedLineTotal(row) : qty * tileUnitRate(row);
    if (row.quantityUnit === "Bag") {
      hasChemicals = true;
      if (isBagPackaging(row)) {
        hasBagPackaging = true;
        bags += qty;
      } else {
        packages += qty;
      }
      weight += qty * (row.packageWeightKg || 0);
      chemicalsSubtotal += gross;
    } else {
      hasTiles = true;
      if (row.quantityUnit === "Box") boxes += qty;
      tilesSubtotal += gross;
    }
  }
  return { tilesSubtotal, chemicalsSubtotal, boxes, bags, packages, hasBagPackaging, weight, hasTiles, hasChemicals };
}

function chemicalBaseRate(row: TileRow) {
  return row.baseRatePerBag ?? String(row.catalogRate ?? row.savedUnitRate ?? "");
}

function PriceSummary({ totals }: { totals: ReturnType<typeof quoteTypeSummary> & { subtotal: number; grandTotal: number } }) {
  return (
    <View style={{ marginTop: 14 }}>
      <Text style={sectionStyles.title}>PRICE SUMMARY</Text>
      <View style={priceStyles.table}>
        {!totals.hasChemicals || totals.hasTiles ? <View style={priceStyles.row}>
          <Text style={priceStyles.label}>{totals.hasChemicals ? "TOTAL BOXES" : "TOTAL QUANTITY"}</Text>
          <Text style={priceStyles.value}>{totals.boxes ? `${Math.round(totals.boxes * 100) / 100}` : ""}</Text>
        </View> : null}
        {totals.hasBagPackaging ? <View style={priceStyles.row}>
          <Text style={priceStyles.label}>TOTAL BAGS</Text>
          <Text style={priceStyles.value}>{totals.bags}</Text>
        </View> : null}
        {totals.packages ? <View style={priceStyles.row}>
          <Text style={priceStyles.label}>OTHER PACKAGES</Text>
          <Text style={priceStyles.value}>{totals.packages}</Text>
        </View> : null}
        {totals.weight ? <View style={priceStyles.row}>
          <Text style={priceStyles.label}>CHEMICAL WEIGHT</Text>
          <Text style={priceStyles.value}>{Math.round(totals.weight * 100) / 100} kg</Text>
        </View> : null}
        <View style={priceStyles.row}>
          <Text style={priceStyles.label}>SUBTOTAL (Rs.)</Text>
          <Text style={priceStyles.value}>{money(totals.subtotal)}</Text>
        </View>
        <View style={[priceStyles.row, priceStyles.totalRow]}>
          <Text style={[priceStyles.label, priceStyles.totalText]}>TOTAL QUOTE (Rs.)</Text>
          <Text style={[priceStyles.value, priceStyles.totalText]}>{money(totals.grandTotal)}</Text>
        </View>
      </View>
    </View>
  );
}

const sectionStyles = StyleSheet.create({
  headerTitle: { fontSize: 19, fontWeight: "700", color: "#111" },
  headerSub: { fontSize: 11, color: "#444" },
  title: { fontSize: 13, fontWeight: "700", color: "#111", textAlign: "center", marginBottom: 6 },
  term: { fontSize: 10.5, color: "#3A3A3A", textAlign: "center", lineHeight: 15 },
  contact: { fontSize: 11, color: "#111", textAlign: "center", marginTop: 12 },
  signature: {
    flexDirection: "row", justifyContent: "space-between", alignItems: "center",
    borderWidth: 1, borderColor: GRID, marginTop: 10, padding: 10, gap: 16,
  },
  sigNote: { fontSize: 10.5, color: "#111", flex: 1 },
  sigLabel: { fontSize: 10.5, fontWeight: "700", color: "#111" },
});

const metaStyles = StyleSheet.create({
  grid: { marginTop: 16 },
  row: { flexDirection: "row" },
  rowSpacing: { marginTop: 10 },
  cell: { flex: 1, paddingHorizontal: 6, gap: spacing.xs },
  customerCell: { flex: 1.8, minWidth: 0 },
  label: { fontSize: 10, fontWeight: "700", color: "#111", textAlign: "center" },
  value: { fontSize: 13, color: "#111", textAlign: "center", borderBottomWidth: 1, borderColor: "#333", paddingBottom: 4 },
  detailInput: { fontSize: 13, color: "#111", textAlign: "center", borderBottomWidth: 1, borderColor: "#333", minHeight: 44 },
});

const brandStyles = StyleSheet.create({
  cell: {
    flex: 1, borderWidth: 1, borderColor: GRID, alignItems: "center", justifyContent: "center",
    paddingVertical: 8, paddingHorizontal: 4,
  },
  name: { fontSize: 11, fontWeight: "700", color: "#111", textAlign: "center" },
  tagline: { fontSize: 9, fontStyle: "italic", color: "#111", textAlign: "center", marginTop: 1 },
});

const priceStyles = StyleSheet.create({
  table: { borderWidth: 1, borderColor: GRID, marginTop: 4, alignSelf: "center", width: "70%" },
  row: { flexDirection: "row", borderTopWidth: 1, borderColor: GRID, backgroundColor: HEAD_GREY },
  totalRow: { backgroundColor: "#DADADA" },
  label: { flex: 1.7, fontSize: 11.5, fontWeight: "700", color: "#111", textAlign: "center", paddingVertical: 6 },
  value: { flex: 1, fontSize: 11.5, color: "#111", textAlign: "center", paddingVertical: 6, borderLeftWidth: 1, borderColor: GRID },
  totalText: { color: "#E00000" },
});

const paperStyles = StyleSheet.create({
  paper: {
    // The preview must use the available editor width. Forcing an A4-like
    // minimum here made desktop overflow horizontally and captured scrolling
    // in the nested scroll view.
    width: "100%", alignSelf: "stretch",
    backgroundColor: "#fff", paddingHorizontal: 30, paddingVertical: 26,
    borderRadius: 2,
    ...(Platform.OS === "web" ? { boxShadow: "0 10px 34px rgba(20,20,20,0.16)" } as any : {}),
  },
  ruleThick: { height: 2, backgroundColor: "#111", marginTop: 8, marginBottom: 2 },
  intro: { fontSize: 12, color: "#111", textAlign: "center", marginTop: 12, lineHeight: 17 },
});

// ---------------------------------------------------------------------------
// SELECTION paper
// ---------------------------------------------------------------------------
// Matches backend/pdf_tiles.py's _SEL_COLS, normalized here as proportions.
// Keeping one column map prevents the editor and generated document drifting.
const SEL_COLS = [11, 70, 35, 74, 32, 59]; // SR / IMAGE / AREA / DETAIL / SIZE / RATE-SQFT
const SEL_COL_TOTAL = SEL_COLS.reduce((total, width) => total + width, 0);

function SelectionPaper(doc: ReturnType<typeof useTilesDoc>) {
  const [pickerRow, setPickerRow] = useState<string | null>(null);
  // Explicit percentage tracks keep every independently-rendered row on the
  // same column geometry, including when a field contains long editable text.
  const flex = (index: number): ViewStyle => ({
    width: `${(SEL_COLS[index] / SEL_COL_TOTAL) * 100}%` as `${number}%`, flexGrow: 0, flexShrink: 0,
  });
  const itemCount = doc.rows.filter((r) => r.productId).length;
  return (
    <View style={{ gap: spacing.lg }}>
      <View style={paperStyles.paper}>
      <SectionHeader title="PRODUCT SELECTION" subtitle="Tiles & Sanitaryware Solutions" />
      <View style={paperStyles.ruleThick} />
      <MetaGrid doc={doc} />
      <Text style={paperStyles.intro}>
        Dear Sir/Madam, thank you for your interest in our products. Please find below the products shortlisted as
        per your selection, for your review and confirmation.
      </Text>
      <TermsAndSignatureBlock />
      </View>

      <View style={paperStyles.paper}>
      <SectionHeader title="PRODUCT DETAILS" subtitle={itemCount ? `Items 1–${itemCount}` : "No items yet"} />
      <View style={paperStyles.ruleThick} />
      <View style={selStyles.table}>
        <View style={[selStyles.tr, { backgroundColor: HEAD_GREY, minHeight: 34 }]}>
          <View style={[selStyles.td, flex(0)]}><Text style={selStyles.th}>{"SR.\nNO."}</Text></View>
          <View style={[selStyles.td, flex(1)]}><Text style={selStyles.th}>PRODUCT IMAGE</Text></View>
          <View style={[selStyles.td, flex(2)]}><Text style={selStyles.th}>AREA</Text></View>
          <View style={[selStyles.td, flex(3)]}><Text style={selStyles.th}>PRODUCT DETAIL</Text></View>
          <View style={[selStyles.td, flex(4)]}><Text style={selStyles.th}>SIZE</Text></View>
          <View style={[selStyles.td, flex(5), { borderRightWidth: 0 }]}>
            <Text style={[selStyles.th, { color: "#E00000" }]}>{"RATE"}</Text>
          </View>
        </View>
        {doc.rows.map((row, index) => (
          <View key={row.key} style={[
            selStyles.tr,
            { minHeight: 92 },
            index === doc.rows.length - 1 && selStyles.lastRow,
            index % 2 === 1 && { backgroundColor: ZEBRA },
          ]}>
            <View style={[selStyles.td, flex(0)]}><Text style={selStyles.cellText}>{index + 1}</Text></View>
            <View style={[selStyles.td, flex(1), { padding: 2 }]}>
              {row.image ? <TileImageCell uri={rowPhotoSources(row)} sku={row.sku} /> : null}
            </View>
            <View style={[selStyles.td, flex(2)]}>
              <CellInput value={row.area} onChangeText={(t) => doc.updateRow(row.key, { area: t })} placeholder="Area" multiline testID={`tiles-area-${index}`} />
            </View>
            <View style={[selStyles.td, flex(3)]}>
              <ProductCell
                row={row}
                onOpenPicker={() => setPickerRow(row.key)}
                onChangeName={(t) => doc.updateRow(row.key, { name: t })}
                testID={`tiles-product-${index}`}
              />
            </View>
            <View style={[selStyles.td, flex(4)]}>
              <TileSizeField
                row={row}
                onChangeText={(size) => doc.updateRow(row.key, { size })}
                onSelect={(size) => void doc.selectRowSize(row.key, size)}
                onLoad={() => void doc.loadRowSizes(row.key, row.productId!)}
                testID={`tiles-size-${index}`}
              />
              {(row.finishVariants?.length || 0) >= 2 ? <TileFinishField row={row} onSelect={(id) => doc.selectRowFinish(row.key, id)} testID={`tiles-finish-${index}`} /> : null}
            </View>
            <View style={[selStyles.td, flex(5), { borderRightWidth: 0 }]}>
              {row.quantityUnit !== "Pieces" && row.priceBasis !== "box" ? <><Text style={selStyles.th}>Rate / Sq.Ft</Text><CellInput value={row.rateSqft} onChangeText={(t) => doc.updateRow(row.key, { rateSqft: t })} testID={`tiles-rate-sqft-${index}`} /></> : null}
              {row.quantityUnit === "Pieces" && row.catalogRate != null ? <Text style={selStyles.th}>Rate / Piece: {money(row.catalogRate)}</Text> : null}
              <Text style={selStyles.th}>Offer Rate</Text>
              <CellInput value={row.offerRate} onChangeText={(t) => doc.updateRow(row.key, { offerRate: t })} red bold testID={`tiles-rate-${index}`} />
            </View>
            <RowSideControls
              isLast={index === doc.rows.length - 1}
              canAdd={doc.rows.length < MAX_ROWS}
              onAdd={doc.addRow}
              onRemove={() => doc.removeRow(row.key)}
              showRemove={doc.rows.length > 1}
            />
          </View>
        ))}
      </View>
      </View>

      <TilesProductPicker
        open={pickerRow !== null}
        onClose={() => setPickerRow(null)}
        onPick={(product, history) => pickerRow !== null && doc.applyProduct(pickerRow, product, history)}
        customerId={doc.customerId}
      />
    </View>
  );
}

const selStyles = StyleSheet.create({
  // Keep every rule on the same physical-pixel grid. Fractional border widths
  // are rounded independently by react-native-web, which lets row dividers
  // and column dividers appear to drift from one another.
  table: { marginTop: 14, borderWidth: 1, borderColor: "#111" },
  tr: { position: "relative", flexDirection: "row", borderBottomWidth: 1, borderColor: "#111", alignItems: "stretch", minWidth: 0 },
  lastRow: { borderBottomWidth: 0 },
  td: {
    borderRightWidth: 1, borderColor: "#111",
    alignItems: "center", justifyContent: "center", paddingHorizontal: 4, paddingVertical: 5,
    // Content must stay inside its allocated flex column; otherwise a long
    // product name or web input can widen one row and misplace its dividers.
    minWidth: 0, overflow: "hidden",
  },
  th: { fontSize: 11, fontWeight: "700", color: "#111", textAlign: "center" },
  cellText: { fontSize: 12.5, color: "#111" },
});

// ---------------------------------------------------------------------------
// QUOTATION paper
// ---------------------------------------------------------------------------
// SR / PRODUCT IMAGE / AREA / PRODUCT DETAIL / SIZE / RATE-SQFT / OFFER RATE /
// RATE-UNIT / QUANTITY / UNIT / TOTAL — mirrors pdf_tiles.py's _QUO_COLS.
// Matches backend/pdf_tiles.py's _QUO_COLS, normalized here as proportions.
const QUO_COLS = [10, 42, 20, 43, 27, 21, 23, 29, 22, 16, 31];
const QUO_COL_TOTAL = QUO_COLS.reduce((total, width) => total + width, 0);

function TileQuoteUnitAction({ row, onApply }: { row: TileRow; onApply: (patch: Partial<TileRow>) => void }) {
  const [open, setOpen] = useState(false);
  const [coverageText, setCoverageText] = useState("");
  const triggerRef = useRef<View>(null);
  const knownCoverage = num(row.boxSqft);
  if (!row.productId || row.priceBasis !== "sqft") return null;
  if (row.quantityUnit === "Box" && knownCoverage > 0) {
    const area = tileAreaForBoxes(num(row.totalBox), knownCoverage);
    return (
      <Pressable accessibilityRole="button" onPress={() => onApply({
        quantityUnit: "Sq. Ft.", totalBox: area > 0 ? String(area) : "",
      })} style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={type.label}>Use sq. ft.</Text>
      </Pressable>
    );
  }
  if (row.quantityUnit !== "Sq. Ft.") return null;
  const coverage = knownCoverage || num(coverageText);
  const boxes = coverage > 0 ? tileBoxesForArea(num(row.totalBox), coverage) : 0;
  const canApply = Number.isFinite(boxes) && boxes > 0;
  return (
    <>
      <Pressable ref={triggerRef} accessibilityRole="button" onPress={() => { setCoverageText(""); setOpen(true); }} style={{ minHeight: 44, justifyContent: "center" }}>
        <Text style={type.label}>Use boxes</Text>
      </Pressable>
      {open ? (
        <Overlay open onClose={() => setOpen(false)} returnFocusRef={triggerRef} title={knownCoverage > 0 ? "Use full boxes" : "Enter box coverage"}
          subtitle={row.name} footer={<Button label={knownCoverage > 0 ? "Use boxes" : "Apply box coverage"} disabled={!canApply} onPress={() => {
            onApply({ boxSqft: String(coverage), quantityUnit: "Box", totalBox: String(boxes) });
            setOpen(false);
          }} />}>
          {knownCoverage > 0 ? <Text style={type.body}>{knownCoverage} sq. ft. per box</Text> :
            <TextField label="Verified square feet per box" keyboardType="decimal-pad" value={coverageText} onChangeText={setCoverageText} />}
          <Text style={type.caption}>{canApply
            ? `${row.totalBox} sq. ft. requires ${boxes} ${boxes === 1 ? "box" : "boxes"}. The line total will update to the full box quantity.`
            : knownCoverage > 0 ? "Enter the area before converting it to boxes." : "Enter the supplier’s confirmed coverage to round the billable area up to full boxes."}</Text>
        </Overlay>
      ) : null}
    </>
  );
}

function QuotationPaper({ canEditPricing, ...doc }: ReturnType<typeof useTilesDoc> & { canEditPricing: boolean }) {
  const [pickerRow, setPickerRow] = useState<string | null>(null);
  // Rows are separate flex containers, so the tracks must be explicit rather
  // than inferred from each row's content. This preserves exact divider
  // positions across the header, product rows, and the totals row.
  const flex = (index: number): ViewStyle => ({
    width: `${(QUO_COLS[index] / QUO_COL_TOTAL) * 100}%` as `${number}%`, flexGrow: 0, flexShrink: 0,
  });
  const totals = { ...quoteTypeSummary(doc.rows), ...doc.previewTotals };
  const tiles = doc.rows.map((row, index) => ({ row, index })).filter(({ row }) => row.quantityUnit !== "Bag");
  const chemicalRows = doc.rows.map((row, index) => ({ row, index })).filter(({ row }) => row.quantityUnit === "Bag");
  const itemCount = doc.rows.filter((r) => r.productId).length;

  const headLabels = [
    "SR.\nNO.", "PRODUCT IMAGE", "AREA", "PRODUCT DETAIL", "SIZE",
    "BASE RATE", "OFFER\nRATE", "RATE / BOX", "QUANTITY", "UNIT", "TOTAL\n(₹)",
  ];
  return (
    <View style={{ gap: spacing.lg }}>
      <View style={paperStyles.paper}>
      <SectionHeader title="PRODUCT QUOTATION" subtitle="Tiles & Sanitaryware Solutions" />
      <View style={paperStyles.ruleThick} />
      <MetaGrid doc={doc} />
      <Text style={paperStyles.intro}>
        Dear Sir/Madam, thank you for your interest in our products. We are pleased to offer our most competitive
        rates for premium tiles and sanitaryware, prepared as per your selection.
      </Text>
      <PriceSummary totals={totals} />
      <TermsAndSignatureBlock hasTransportTerms={Boolean(doc.header.transportationStatus || doc.header.transportationNote.trim())} />
      </View>

      <View style={paperStyles.paper}>
      <SectionHeader title="PRODUCT DETAILS" subtitle={itemCount ? `Items 1–${itemCount}` : "No items yet"} />
      <View style={paperStyles.ruleThick} />
      {totals.hasTiles && totals.hasChemicals ? <Text style={[sectionStyles.title, { marginTop: spacing.md }]}>TILES</Text> : null}
      {(!totals.hasChemicals || totals.hasTiles) ? <View style={quoStyles.table}>
        <View style={[quoStyles.tr, { backgroundColor: HEAD_GREY, minHeight: 34 }]}>
          {headLabels.map((h, i) => (
            <View key={h} style={[quoStyles.td, flex(i), i === headLabels.length - 1 && { borderRightWidth: 0 }]}>
              <Text style={[quoStyles.th, i === 5 && { color: "#E00000" }]}>{h}</Text>
            </View>
          ))}
        </View>
        {tiles.filter(({ row }) => !totals.hasChemicals || row.productId).map(({ row, index }) => (
          <View key={row.key} style={[
            quoStyles.tr,
            { minHeight: 96 },
            index % 2 === 1 && { backgroundColor: ZEBRA },
          ]}>
            <View style={[quoStyles.td, flex(0)]}><Text style={quoStyles.cellText}>{index + 1}</Text></View>
            <View style={[quoStyles.td, flex(1), { padding: 2 }]}>
              {row.productId ? <TileImageCell uri={rowPhotoSources(row)} sku={row.sku} /> : null}
            </View>
            <View style={[quoStyles.td, flex(2)]}>
              <CellInput value={row.area} onChangeText={(t) => doc.updateRow(row.key, { area: t })} placeholder="Area" multiline testID={`tiles-area-${index}`} />
            </View>
            <View style={[quoStyles.td, flex(3)]}>
              <ProductCell
                row={row}
                bold
                onOpenPicker={() => setPickerRow(row.key)}
                onChangeName={(t) => doc.updateRow(row.key, { name: t })}
                testID={`tiles-product-${index}`}
              />
            </View>
            <View style={[quoStyles.td, flex(4)]}>
              <TileSizeField
                row={row}
                onChangeText={(size) => doc.updateRow(row.key, { size })}
                onSelect={(size) => void doc.selectRowSize(row.key, size)}
                onLoad={() => void doc.loadRowSizes(row.key, row.productId!)}
                testID={`tiles-size-${index}`}
              />
              <TileFinishField row={row} onSelect={(id) => doc.selectRowFinish(row.key, id)} testID={`tiles-finish-${index}`} />
            </View>
            <View style={[quoStyles.td, flex(5)]}>
              {(row.quantityUnit === "Pieces" || row.priceBasis === "box") ? <Text style={quoStyles.cellText}>{row.quantityUnit === "Pieces" && row.catalogRate != null ? `${money(row.catalogRate)} / piece` : "—"}</Text> : <><Text style={quoStyles.th}>per sq.ft</Text><CellInput value={row.rateSqft} onChangeText={(t) => doc.updateRow(row.key, { rateSqft: t })} red bold testID={`tiles-rate-sqft-${index}`} /></>}
            </View>
            <View style={[quoStyles.td, flex(6)]}>
              <CellInput value={row.offerRate} onChangeText={(t) => doc.updateRow(row.key, { offerRate: t })} bold testID={`tiles-offer-rate-${index}`} />
            </View>
            <View style={[quoStyles.td, flex(7)]}>
              <Text style={quoStyles.rateBox} testID={`tiles-rate-box-${index}`}>{row.productId ? boxRateText(row) : ""}</Text>
              <TileBoxPackaging row={row} />
            </View>
            <View style={[quoStyles.td, flex(8)]}>
              <CellInput value={row.totalBox} onChangeText={(t) => doc.updateRow(row.key, { totalBox: t })} bold testID={`tiles-total-box-${index}`} />
            </View>
            <View style={[quoStyles.td, flex(9)]}>
              <Text style={quoStyles.cellText} testID={`tiles-quantity-unit-${index}`}>{row.productId ? quantityUnitLabel(row.quantityUnit) : ""}</Text>
              <TileQuoteUnitAction row={row} onApply={patch => doc.updateRow(row.key, patch)} />
            </View>
            <View style={[quoStyles.td, flex(10), { borderRightWidth: 0 }]}>
              <CellInput value={lineTotalInputValue(row)} onChangeText={(t) => doc.updateRow(row.key, { total: t })} testID={`tiles-total-${index}`} />
            </View>
            <RowSideControls
              isLast={index === doc.rows.length - 1}
              canAdd={doc.rows.length < MAX_ROWS}
              onAdd={doc.addRow}
              onRemove={() => doc.removeRow(row.key)}
              showRemove={doc.rows.length > 1}
            />
          </View>
        ))}
      </View> : null}
      {totals.hasChemicals ? (
        <>
          <Text style={[sectionStyles.title, { marginTop: spacing.md }]}>TILES CHEMICALS</Text>
          <ChemicalQuotationRows rows={chemicalRows} doc={doc} openPicker={setPickerRow} canEditPricing={canEditPricing} />
          {tiles.filter(({ row }) => !row.productId).map(({ row, index }) => (
            <View key={row.key} style={{ paddingVertical: spacing.md }}>
              <ProductCell row={row} onOpenPicker={() => setPickerRow(row.key)} onChangeName={() => {}} testID={`tiles-product-${index}`} />
            </View>
          ))}
        </>
      ) : null}
      <View style={[quoStyles.table, !totals.hasChemicals && { marginTop: 0, borderTopWidth: 0 }]}>
        <View style={[quoStyles.tr, { padding: spacing.md }]} testID="tiles-transportation-row">
          <TransportationFields doc={doc} />
        </View>
        {[
          ...(totals.hasTiles && totals.hasChemicals ? [
            { label: "TILES SUBTOTAL", value: totals.tilesSubtotal },
            { label: "CHEMICALS SUBTOTAL", value: totals.chemicalsSubtotal },
          ] : []),
          { label: "SUBTOTAL", value: totals.subtotal },
          ...(totals.discount ? [{ label: "DISCOUNT", value: -totals.discount }] : []),
          { label: "TOTAL QUOTE", value: totals.grandTotal },
        ].map(({ label, value }, index, entries) => (
          <View key={label} style={[quoStyles.tr, { backgroundColor: HEAD_GREY }, index === entries.length - 1 && quoStyles.lastRow]}>
            <View style={[quoStyles.td, quoStyles.summaryLabel]}><Text style={quoStyles.th}>{label}</Text></View>
            <View style={[quoStyles.td, flex(10), { borderRightWidth: 0 }]}><Text style={quoStyles.rateBox}>{value < 0 ? `−${money(-value)}` : money(value)}</Text></View>
          </View>
        ))}
      </View>
      </View>

      <TilesProductPicker
        open={pickerRow !== null}
        onClose={() => setPickerRow(null)}
        onPick={(product, history) => pickerRow !== null && doc.applyProduct(pickerRow, product, history)}
        customerId={doc.customerId}
        allowChemicals
      />
    </View>
  );
}

const CHEMICAL_COLUMNS = [
  ["SR. NO.", "5%"], ["PRODUCT IMAGE", "16%"], ["PRODUCT NAME", "29%"], ["KG", "7%"],
  ["RATE", "10%"], ["OFFER RATE", "11%"], ["BAGS", "9%"], ["TOTAL (₹)", "13%"],
] as const;

function ChemicalQuotationRows({ rows, doc, openPicker, canEditPricing }: {
  rows: { row: TileRow; index: number }[];
  doc: ReturnType<typeof useTilesDoc>;
  openPicker: (key: string) => void; canEditPricing: boolean;
}) {
  const hasOtherPackaging = rows.some(({ row }) => !isBagPackaging(row));
  return (
    <View style={quoStyles.table}>
      <View style={[quoStyles.tr, { backgroundColor: HEAD_GREY, minHeight: 34 }]}>
        {CHEMICAL_COLUMNS.map(([label, width], column) => (
          <View key={label} style={[quoStyles.td, { width }, column === 7 && { borderRightWidth: 0 }]}>
            <Text style={quoStyles.th}>{label === "BAGS" && hasOtherPackaging ? "QUANTITY" : label}</Text>
          </View>
        ))}
      </View>
      {rows.map(({ row, index }, position) => {
        const cells = [
          <Text key="index" style={quoStyles.cellText}>{index + 1}</Text>,
          <TileImageCell key="image" uri={rowPhotoSources(row)} sku={row.sku} />,
          <View key="product" style={{ alignSelf: "stretch", flex: 1 }}>
            <ProductCell row={row} bold onOpenPicker={() => openPicker(row.key)}
              onChangeName={(name) => doc.updateRow(row.key, { name })} testID={`tiles-product-${index}`} />
          </View>,
          <Text key="weight" style={quoStyles.cellText}>{row.packageWeightKg ?? "—"}</Text>,
          <CellInput key="baseRate" accessibilityLabel="Base rate per bag" keyboardType="decimal-pad" editable={canEditPricing}
            value={chemicalBaseRate(row)} onChangeText={(baseRatePerBag) => doc.updateRow(row.key, { baseRatePerBag })} testID={`tiles-base-rate-${index}`} />,
          <CellInput key="offerRate" accessibilityLabel="Offer rate per bag" keyboardType="decimal-pad" editable={canEditPricing} value={row.offerRate} onChangeText={(offerRate) => doc.updateRow(row.key, { offerRate })} bold testID={`tiles-offer-rate-${index}`} />,
          <View key="quantity" style={{ alignSelf: "stretch" }}>
            <CellInput accessibilityLabel="Bag quantity" inputMode="numeric" editable={canEditPricing} value={row.totalBox} onChangeText={(totalBox) => doc.updateRow(row.key, { totalBox })} bold testID={`tiles-total-box-${index}`} />
            {hasOtherPackaging ? <Text style={type.caption}>{row.packagingUnit || "Bag"}</Text> : null}
          </View>,
          <Text key="total" style={quoStyles.rateBox} testID={`tiles-total-${index}`}>{money(resolvedLineTotal(row))}</Text>,
        ];
        return (
          <View key={row.key} style={[quoStyles.tr, { minHeight: 96 }, position % 2 === 1 && { backgroundColor: ZEBRA }, position === rows.length - 1 && quoStyles.lastRow]}>
            {cells.map((cell, column) => <View key={CHEMICAL_COLUMNS[column][0]} style={[
              quoStyles.td, { width: CHEMICAL_COLUMNS[column][1] }, column === 7 && { borderRightWidth: 0 },
            ]}>{cell}</View>)}
            <RowSideControls isLast={index === doc.rows.length - 1} canAdd={doc.rows.length < MAX_ROWS}
              onAdd={doc.addRow} onRemove={() => doc.removeRow(row.key)} showRemove={doc.rows.length > 1} />
          </View>
        );
      })}
    </View>
  );
}

const quoStyles = StyleSheet.create({
  // Use whole-pixel rules throughout the grid. Mixed 1.25px internal lines
  // and 1.5px outer borders created browser rounding seams between rows.
  table: { marginTop: 14, borderWidth: 1, borderColor: "#111" },
  // Product entries are deliberately horizontal rows: the same flex column
  // proportions are used by the header, each product and the total row.
  tr: { position: "relative", flexDirection: "row", borderBottomWidth: 1, borderColor: "#111", alignItems: "stretch", backgroundColor: "#fff", minWidth: 0 },
  lastRow: { borderBottomWidth: 0 },
  td: {
    borderRightWidth: 1, borderColor: "#111",
    alignItems: "center", justifyContent: "center", paddingHorizontal: 3, paddingVertical: 8,
    minWidth: 0, overflow: "hidden",
  },
  th: { fontSize: 10.2, fontWeight: "700", color: "#111", textAlign: "center" },
  cellText: { fontSize: 12, color: "#111" },
  rateBox: { fontSize: 11, fontWeight: "700", textAlign: "center", color: "#111" },
  summaryLabel: { flex: 1, alignItems: "flex-end", paddingHorizontal: 10 },
});

function boxRateText(row: TileRow): string {
  const rate = tileQuotationBoxRate(row);
  return rate == null ? "—" : money(rate);
}

function TileBoxPackaging({ row }: { row: TileRow }) {
  if (!row.productId || !row.boxSqft && !row.pcsBox) return null;
  return (
    <Text style={type.caption}>
      {[row.pcsBox && `${row.pcsBox} pcs/box`, row.boxSqft && `${row.boxSqft} sq. ft./box`].filter(Boolean).join(" · ")}
    </Text>
  );
}

function TransportationFields({ doc, compact = false }: { doc: ReturnType<typeof useTilesDoc>; compact?: boolean }) {
  const { transportationStatus, transportationFee, transportationNote } = doc.header;
  return (
    <View style={[{ minWidth: 0, gap: spacing.md }, !compact && { flex: 1 }]}>
      <Text style={type.titleSm}>Transportation</Text>
      <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "flex-start", gap: spacing.md }}>
        <View style={{ flex: compact ? undefined : 1, gap: spacing.sm }}>
          <Text style={type.label}>Status or arrangement</Text>
          <Dropdown
            label={transportationStatus ? TRANSPORTATION_STATUSES[transportationStatus] : "Choose transportation status"}
            testID="tiles-transportation-status"
            items={(Object.entries(TRANSPORTATION_STATUSES) as [TransportationStatus, string][]).map(([status, label]) => ({
              label,
              onPress: () => doc.setTransportationStatus(status),
            }))}
          />
        </View>
        {transportationAcceptsAmount(transportationStatus) ? <TextField
          containerStyle={{ flex: compact ? undefined : 1 }}
          label="Transportation amount (₹, optional)"
          value={transportationFee}
          onChangeText={(value: string) => doc.setHeaderField("transportationFee", value)}
          keyboardType="decimal-pad"
          error={Number.isNaN(enteredTransportationAmount(doc.header)) ? "Enter a valid amount or leave it blank." : null}
          testID={compact ? "mobile-transportation-fee" : "tiles-transportation-fee"}
        /> : null}
      </View>
      <TextField
        label="Transportation note (optional)"
        value={transportationNote}
        onChangeText={(value: string) => doc.setHeaderField("transportationNote", value)}
        multiline
        scrollEnabled={false}
        maxLength={500}
        style={Platform.OS === "web" ? { overflow: "hidden" } : undefined}
        testID="tiles-transportation-note"
      />
    </View>
  );
}

// ---------------------------------------------------------------------------
// MOBILE EDITOR (phone widths only) — application-first presentation of the
// exact same `doc` returned by useTilesDoc() above. See the file header for
// why this exists as a genuinely separate presentation rather than a
// reflowed/scaled paper. Every handler called below (updateRow, addRow,
// removeRow, applyProduct, setHeaderField, generatePdf,
// placeOrder, runWorkflowAction, pickCustomer) is the identical function the
// paper views call — one document model, one autosave path, one set of
// backend calls.
// ---------------------------------------------------------------------------
type MobileFieldKey = "area" | "size" | "finish" | "rateSqft" | "pieceRate" | "offerRate" | "rateBox" | "totalBox" | "quantityUnit" | "total" | "weight" | "baseRate" | "baseRatePerBag";
type MobileFieldDef = { key: MobileFieldKey; label: string; numeric?: boolean };

// Mirrors SEL_COLS / QUO_COLS above — Selection intentionally carries only
// the fields the printed selection sheet has (no pricing beyond rate/sqft);
// Quotation carries the full pricing grid. Keeping this list in sync with
// the paper's own column set is a manual but small surface (3 vs 9 fields).
const MOBILE_FIELDS: Record<TilesDocType, MobileFieldDef[]> = {
  tiles_selection: [
    { key: "area", label: "Area / Room" },
    { key: "size", label: "Size" },
    { key: "finish", label: "Finish" },
    { key: "rateSqft", label: "Rate / Sq.Ft", numeric: true },
    { key: "pieceRate", label: "Rate / Piece" },
    { key: "offerRate", label: "Offer Rate", numeric: true },
  ],
  tiles_quotation: [
    { key: "area", label: "Area / Room" },
    { key: "size", label: "Size" },
    { key: "finish", label: "Finish" },
    { key: "rateSqft", label: "Rate / Sq.Ft", numeric: true },
    { key: "pieceRate", label: "Rate / Piece" },
    { key: "baseRate", label: "Base rate / box" },
    { key: "offerRate", label: "Offer Rate", numeric: true },
    { key: "rateBox", label: "Rate / Box" },
    { key: "totalBox", label: "Quantity", numeric: true },
    { key: "quantityUnit", label: "Unit" },
    { key: "total", label: "Line Total (Rs.)", numeric: true },
  ],
};

function SaveStatusPill({ state, onRetry }: { state: TileSaveState; onRetry: () => void }) {
  if (state === "idle") return null;
  const meta = {
    local: { label: "Draft saved on this device", tone: colors.onSurfaceMuted, icon: "save" as const },
    saving: { label: "Saving…", tone: colors.onSurfaceMuted, icon: "loader" as const },
    saved: { label: "All changes saved", tone: colors.success, icon: "check-circle" as const },
    review: { label: "Review the customer to sync this draft.", tone: colors.onSurfaceMuted, icon: "user" as const },
    error: { label: "Could not sync this draft. Retry save.", tone: colors.error, icon: "alert-circle" as const },
  }[state];
  return (
    <View role={state === "error" ? "alert" : "status"} style={[mobileStyles.savePill, { flexWrap: "wrap" }]}>
      <Feather name={meta.icon} size={12} color={meta.tone} />
      <Text style={[mobileStyles.savePillText, { color: meta.tone }]}>{meta.label}</Text>
      {state === "error" ? <Button label="Retry save" variant="secondary" onPress={onRetry} /> : null}
      {state === "review" ? <Button label="Review customer" variant="secondary" onPress={onRetry} /> : null}
    </View>
  );
}

function SummaryLine({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <View style={mobileStyles.summaryLine}>
      <Text style={[mobileStyles.summaryLabel, bold && mobileStyles.summaryBold]}>{label}</Text>
      <Text style={[mobileStyles.summaryValue, bold && mobileStyles.summaryBold]}>{value}</Text>
    </View>
  );
}

function MobileRowCard({
  doc, row, index, docType, onOpenPicker, fieldColumns, isPhone, canEditPricing,
}: {
  doc: ReturnType<typeof useTilesDoc>; row: TileRow; index: number; docType: TilesDocType; onOpenPicker: () => void; fieldColumns: number; isPhone: boolean; canEditPricing: boolean;
}) {
  const chemical = row.quantityUnit === "Bag";
  const fields: MobileFieldDef[] = chemical
    ? [{ key: "weight", label: isBagPackaging(row) ? "KG per bag" : "KG per package" },
      { key: "baseRatePerBag", label: "Rate", numeric: true }, { key: "offerRate", label: "Offer rate", numeric: true },
      { key: "totalBox", label: isBagPackaging(row) ? "Bags" : "Quantity", numeric: true },
      { key: "total", label: "Line total (₹)" }]
    : MOBILE_FIELDS[docType];
  const compact = fieldColumns > 1;
  const productName = tileProductName(row.name, row.size);
  return (
    <View style={mobileStyles.rowCard} testID={`mobile-row-${index}`}>
      <View style={mobileStyles.productHeader}>
        {row.productId ? (
        <Pressable accessibilityRole="button" onPress={onOpenPicker} style={mobileStyles.productImage} testID={`mobile-thumb-${index}`} accessibilityLabel={row.productId ? "Change product image" : "Select product image"}>
          <ProductImage source={rowPhotoSources(row)} contentFit="contain" frameInset={0} borderRadius={radius.md} disableSkeleton frameBackground={colors.surface} style={{ width: "100%", height: "100%" }} accessibilityLabel="Quotation product image" fallbackLabel={row.sku} />
        </Pressable>
        ) : null}
        <View style={mobileStyles.rowHeading}>
          <View style={{ flex: 1, minWidth: 0 }}>
            {row.productId ? (
              <>
                <View>
                  <Text
                    aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
                    style={[mobileStyles.rowTitleText, mobileStyles.rowTitleMeasure]}
                  >{productName || " "}</Text>
                  <TextInput
                    value={productName}
                    onChangeText={(name) => doc.updateRow(row.key, { name })}
                    multiline
                    scrollEnabled={false}
                    accessibilityLabel={`Product name for item ${index + 1}`}
                    style={[mobileStyles.rowTitleText, mobileStyles.rowTitleInput]}
                    testID={`mobile-name-${index}`}
                  />
                </View>
                <Pressable accessibilityRole="button" accessibilityLabel={`Change product from ${row.name}`} onPress={onOpenPicker} style={mobileStyles.swapRow} testID={`mobile-swap-${index}`}>
                  <Feather name="refresh-cw" size={11} color={colors.brand} />
                  <Text style={mobileStyles.swapLabel}>Change product</Text>
                </Pressable>
              </>
            ) : (
              <Pressable accessibilityRole="button" accessibilityLabel="Select a product" onPress={onOpenPicker} style={mobileStyles.selectBtn} testID={`mobile-select-product-${index}`}>
                <Feather name="search" size={14} color={colors.brand} />
                <Text style={mobileStyles.selectLabel}>Select product…</Text>
              </Pressable>
            )}
          </View>
          {index > 0 || doc.rows.length > 1 ? (
            <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${row.name || `product row ${index + 1}`}`} onPress={() => doc.removeRow(row.key)} style={mobileStyles.deleteBtn} testID={`mobile-remove-row-${index}`}>
              <Feather name="trash-2" size={15} color={colors.error} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {row.productId ? <View style={[mobileStyles.fieldStack, compact && mobileStyles.fieldGrid]}>
        {fields.filter(f => {
          if (f.key === "finish") return Boolean(row.finish || row.finishVariants?.length);
          if (f.key === "rateSqft") return row.quantityUnit !== "Pieces" && row.priceBasis !== "box";
          if (f.key === "pieceRate") return row.quantityUnit === "Pieces" && row.catalogRate != null;
          if (f.key === "baseRate") return row.priceBasis === "box" && row.catalogRate != null;
          return true;
        }).map((f) => (
          <View key={f.key} style={compact && !(isPhone && f.key === "area") ? { width: fieldColumns === 3 ? "32%" : "49%", minWidth: 0 } : mobileStyles.fieldFull}>
            {f.key === "area" ? (
              <TextField label="Area / Room" value={row.area} onChangeText={(area) => doc.updateRow(row.key, { area })} testID={`mobile-area-${index}`} />
            ) : f.key === "size" ? (
              <View style={{ gap: spacing.sm }}>
                <Text style={type.label}>Size</Text>
                <TileSizeField
                  row={row}
                  onChangeText={(size) => doc.updateRow(row.key, { size })}
                  onSelect={(size) => void doc.selectRowSize(row.key, size)}
                  onLoad={() => void doc.loadRowSizes(row.key, row.productId!)}
                  testID={`mobile-${f.key}-${index}`}
                  mobile
                />
              </View>
            ) : f.key === "finish" ? (
              <View style={{ gap: spacing.sm }}><TileFinishField row={row} onSelect={(id) => doc.selectRowFinish(row.key, id)} testID={`mobile-tiles-finish-${index}`} mobile /></View>
            ) : f.key === "weight" || f.key === "baseRate" || (chemical && f.key === "total") ? (
              <>
                <Text style={type.label}>{f.label}</Text>
                <Text style={type.body} testID={`mobile-${f.key}-${index}`}>{f.key === "weight"
                  ? row.packageWeightKg ?? "—" : f.key === "baseRate"
                    ? row.catalogRate == null ? "—" : money(row.catalogRate)
                    : money(resolvedLineTotal(row))}</Text>
              </>
            ) : f.key === "pieceRate" ? (
              <><Text style={type.label}>Rate / Piece</Text><Text style={type.body} testID={`mobile-piece-rate-${index}`}>{money(row.catalogRate || 0)}</Text></>
            ) : f.key === "rateBox" ? (
              <>
                <Text style={type.label}>{f.label}</Text>
                <Text style={type.body} testID={`mobile-rate-box-${index}`}>{boxRateText(row)}</Text>
                <TileBoxPackaging row={row} />
              </>
            ) : f.key === "quantityUnit" ? (
              <>
                <Text style={type.label}>Unit</Text>
                <Text style={type.body} testID={`mobile-quantity-unit-${index}`}>{quantityUnitLabel(row.quantityUnit)}</Text>
                <TileQuoteUnitAction row={row} onApply={patch => doc.updateRow(row.key, patch)} />
              </>
            ) : (
              <TextField
                label={f.label}
                value={f.key === "total" ? lineTotalInputValue(row) : f.key === "baseRatePerBag" ? chemicalBaseRate(row) : row[f.key]}
                onChangeText={(value: string) => doc.updateRow(row.key, { [f.key]: value })}
                keyboardType={f.numeric ? "decimal-pad" : "default"}
                inputMode={chemical && f.key === "totalBox" ? "numeric" : undefined}
                editable={!chemical || canEditPricing}
                testID={`mobile-${f.key}-${index}`}
                helper={chemical && f.key === "totalBox" && !isBagPackaging(row) ? row.packagingUnit || undefined : undefined}
              />
            )}
          </View>
        ))}
      </View> : null}
    </View>
  );
}

function MobileTilesEditor({
  docType, doc, router, onDelete, canDelete, canMarkSent, workspaceWidth, canEditPricing,
}: { docType: TilesDocType; doc: ReturnType<typeof useTilesDoc>; router: ReturnType<typeof useRouter>; onDelete: () => void; canDelete: boolean; canMarkSent: boolean; workspaceWidth: number; canEditPricing: boolean }) {
  const { isPhone } = useBp();
  const { fontScale } = useWindowDimensions();
  // Pair short fields where they fit; larger accessibility text reclaims a column.
  const fieldWidth = workspaceWidth / Math.max(1, fontScale);
  const fieldColumns = fieldWidth >= 720 ? 3 : fieldWidth >= 376 ? 2 : 1;
  const splitCustomerFields = !isPhone && fieldWidth >= 560;
  const insets = useSafeAreaInsets();
  const inputActive = useInputActive();
  const controlsCollapsed = useWorkspaceControlsCollapsed();
  const hideDock = inputActive || controlsCollapsed;
  const [pickerRow, setPickerRow] = useState<string | null>(null);
  const isSelection = docType === "tiles_selection";
  const title = isSelection ? "Tiles Selection" : "Tiles Quotation";
  const itemCount = doc.rows.filter((r) => r.productId).length;

  const totals = useMemo(() => ({ ...quoteTypeSummary(doc.rows), ...doc.previewTotals }), [doc.rows, doc.previewTotals]);
  const indexedRows = doc.rows.map((row, index) => ({ row, index }));
  const renderRow = ({ row, index }: { row: TileRow; index: number }) => (
    <MobileRowCard key={row.key} doc={doc} row={row} index={index} docType={docType} fieldColumns={fieldColumns} isPhone={isPhone} canEditPricing={canEditPricing} onOpenPicker={() => setPickerRow(row.key)} />
  );

  const canOrder = Boolean(doc.docId && itemCount && canPlaceOrder(docType, doc.status));
  const pdf = { label: "Download PDF", icon: "download" as const, onPress: doc.generatePdf, loading: doc.busy === "pdf", testID: "tiles-mobile-download-pdf" };
  const primaryAction = doc.workflowAction
    ? { label: doc.workflowAction.label, onPress: doc.runWorkflowAction, loading: doc.busy === "workflow", icon: "arrow-right-circle" as const, testID: "tiles-mobile-primary-action" }
    : canOrder
      ? { label: "Place Order", onPress: doc.placeOrder, loading: doc.busy === "order", icon: "shopping-cart" as const, testID: "tiles-mobile-primary-action" }
      : !isSelection && !doc.docId
        ? { label: "Save draft", onPress: doc.retrySave, loading: doc.saveState === "saving", icon: "save" as const, testID: "tiles-mobile-primary-action" }
        : pdf;
  const actionItems: MenuItem[] = [
    { label: "Share PDF", icon: "message-circle", onPress: doc.prepareWhatsApp, disabled: !!doc.busy, testID: "tiles-mobile-whatsapp-draft" },
  ];
  if (primaryAction !== pdf) actionItems.push({ ...pdf, disabled: !!doc.busy });
  if (!isSelection) actionItems.push({
    label: "Download Excel", icon: "download", onPress: doc.generateExcel, disabled: !!doc.busy, testID: "tiles-mobile-download-excel",
  });
  if (canMarkSent) actionItems.push({
    label: "Mark as sent", icon: "check", onPress: doc.openMarkSent, disabled: !!doc.busy, testID: "tiles-mobile-mark-sent",
  });
  if (doc.hasDraft && canDelete) actionItems.push({
    label: doc.docId ? isSelection ? "Delete selection" : "Delete quotation" : "Discard draft",
    icon: "trash-2", tone: "risk", onPress: onDelete, disabled: !!doc.busy,
  });
  const customerSummary = [
    doc.header.customerName.trim(),
    formatDepartmentPhone(doc.header.phone, TILES_FLOOR_ID),
  ].filter(Boolean).join(" · ");
  const statusLabel = tilesStageLabel(docType, doc.status).split(" — ").at(-1);

  return (
    <SafeAreaView style={{ flex: 1, minHeight: 0, overflow: "hidden", backgroundColor: colors.surfaceSecondary }} edges={isPhone ? ["left", "right"] : ["top", "left", "right"]}>
      <View style={[mobileStyles.header, controlsCollapsed && { display: "none" }]}>
        <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.replace("/(admin)/tiles" as any)} style={shellStyles.backBtn} testID="tiles-back">
          <Feather name="chevron-left" size={20} color={colors.onSurface} />
        </Pressable>
        <View style={mobileStyles.grow}>
          <Text style={type.titleSm} accessibilityRole="header" testID="tiles-mobile-document-number">{doc.docNumberServer || doc.header.docNumber || title}</Text>
          <View style={mobileStyles.statusRow}>
            <Text style={type.caption} testID={isSelection ? undefined : "tiles-quotation-status"}>{statusLabel}</Text>
            {doc.customerCompleted ? <Text testID="quotation-customer-completed" style={[type.caption, { color: colors.success }]}>100% completed</Text> : null}
          </View>
        </View>
        <Menu triggerLabel="More actions" triggerTestID="tiles-mobile-menu" items={actionItems}>
          <View style={mobileStyles.menuTrigger}>
            {doc.busy && !primaryAction.loading
              ? <ActivityIndicator size="small" color={colors.brand} />
              : <Feather name="more-horizontal" size={22} color={colors.onSurface} />}
          </View>
        </Menu>
      </View>

      {doc.loading ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={colors.brand} />
        </View>
      ) : (
        <KeyboardAvoidingView style={{ flex: 1, minHeight: 0 }} behavior={Platform.OS === "ios" ? "padding" : undefined} keyboardVerticalOffset={Platform.OS === "ios" ? 8 : 0}>
          <ScrollView
            testID="tiles-mobile-editor-scroll"
            style={{ flex: 1, minHeight: 0 }}
            contentContainerStyle={{ padding: spacing.lg, gap: spacing.lg }}
            keyboardShouldPersistTaps="handled"
          >
            <SaveStatusPill state={doc.saveState} onRetry={() => void doc.retrySave()} />
            {doc.workflowError ? <Text role="alert" style={{ color: colors.error, fontSize: 13 }}>{doc.workflowError}</Text> : null}

            <Card padding={spacing.md}>
              <Disclosure title="Customer details" summary={customerSummary || undefined} defaultOpen summaryWhenCollapsed>
                <View style={[mobileStyles.fieldStack, splitCustomerFields && mobileStyles.fieldGrid]}>
                  <View style={splitCustomerFields ? mobileStyles.halfField : mobileStyles.fieldFull}><FormFieldCustomerName doc={doc} /></View>
                  <View style={splitCustomerFields ? mobileStyles.halfField : mobileStyles.fieldFull}><TextField label="Contact no." value={doc.header.phone} onChangeText={(phone) => doc.setHeaderField("phone", phone)} keyboardType="phone-pad" testID="mobile-phone" /></View>
                </View>
                <TextField label={isSelection ? "Address" : "Address (required)"} value={doc.header.address} onChangeText={(address) => doc.setHeaderField("address", address)} multiline style={mobileStyles.addressInput} testID="mobile-address" />
                <Disclosure title="Document details">
                  <View style={[mobileStyles.fieldStack, splitCustomerFields && mobileStyles.fieldGrid]}>
                    <View style={splitCustomerFields ? mobileStyles.halfField : mobileStyles.fieldFull}>
                      <TextField label="Date" value={doc.header.docDate} onChangeText={(date) => doc.setHeaderField("docDate", date)} testID="mobile-date" />
                    </View>
                    <View style={splitCustomerFields ? mobileStyles.halfField : mobileStyles.fieldFull}>
                      <TextField label={isSelection ? "Selection no." : "Quotation no."} value={doc.header.docNumber} onChangeText={(number) => doc.setHeaderField("docNumber", number)} testID="mobile-doc-number" />
                    </View>
                  </View>
                  {!doc.partner && doc.legacyPartnerLabel ? <Text style={type.caption}>Recorded reference: {documentReferenceText(doc.legacyPartnerLabel)}</Text> : null}
                  <ReferrerField key={doc.referenceScope} label="Architect / interior designer" floorId={TILES_FLOOR_ID} value={doc.partner} onChange={doc.pickPartner} showCode={false} />
                  <StaffNameFields doc={doc} />
                </Disclosure>
              </Disclosure>
            </Card>

            <View style={{ gap: spacing.sm }}>
              <Text style={mobileStyles.sectionTitle}>Products{itemCount ? ` (${itemCount})` : ""}</Text>
              {totals.hasTiles && totals.hasChemicals ? <Text style={type.label}>Tiles</Text> : null}
              {indexedRows.filter(({ row }) => row.quantityUnit !== "Bag" && (!totals.hasChemicals || row.productId)).map(renderRow)}
              {totals.hasChemicals ? <Text style={type.label}>Tiles Chemicals</Text> : null}
              {indexedRows.filter(({ row }) => row.quantityUnit === "Bag").map(renderRow)}
              {totals.hasChemicals ? indexedRows.filter(({ row }) => !row.productId).map(({ row, index }) => (
                <Button key={row.key} label="Select product" icon="search" variant="secondary" onPress={() => setPickerRow(row.key)} testID={`mobile-select-product-${index}`} />
              )) : null}
              <Button
                label="Add product" icon="plus" variant="secondary" fullWidth
                onPress={doc.addRow} disabled={doc.rows.length >= MAX_ROWS}
                testID="mobile-add-row"
              />
            </View>

            {!isSelection ? (
              <>
              <Card padding={spacing.md}>
                <TransportationFields doc={doc} compact />
              </Card>
              <Card padding={spacing.md} style={{ gap: spacing.sm }}>
                <Text accessibilityRole="header" style={mobileStyles.sectionTitle}>Quotation summary</Text>
                {!totals.hasChemicals || totals.hasTiles ? <SummaryLine label="Total boxes" value={totals.boxes ? String(Math.round(totals.boxes * 100) / 100) : "—"} /> : null}
                {totals.hasBagPackaging ? <SummaryLine label="Total bags" value={String(totals.bags)} /> : null}
                {totals.packages ? <SummaryLine label="Other packages" value={String(totals.packages)} /> : null}
                {totals.weight ? <SummaryLine label="Total weight" value={`${Math.round(totals.weight * 100) / 100} kg`} /> : null}
                {totals.hasTiles && totals.hasChemicals ? <>
                  <SummaryLine label="Tiles subtotal" value={money(totals.tilesSubtotal)} />
                  <SummaryLine label="Chemicals subtotal" value={money(totals.chemicalsSubtotal)} />
                </> : null}
                <SummaryLine label="Subtotal" value={money(totals.subtotal)} />
                {totals.discount ? <SummaryLine label="Discount" value={`−${money(totals.discount)}`} /> : null}
                <SummaryLine label="Total quote" value={money(totals.grandTotal)} bold />
              </Card>
              </>
            ) : null}
          </ScrollView>
        </KeyboardAvoidingView>
      )}

      {/* Keep actions mounted, but reclaim their entire height while editing.
          The shared focus hook also waits for blur-triggering presses to settle.
          Android already resizes the app for its keyboard; another height
          adjustment or a measured absolute footer would shrink/cover the form. */}
      <View
        testID="tiles-mobile-workflow-dock"
        {...(Platform.OS === "web" ? { dataSet: { keyboardActionBar: "true" } } : {})}
        pointerEvents={hideDock ? "none" : "auto"}
        accessibilityElementsHidden={hideDock}
        importantForAccessibility={hideDock ? "no-hide-descendants" : "auto"}
        aria-hidden={hideDock}
        style={[mobileStyles.bottomBar, { paddingBottom: Math.max(spacing.sm, insets.bottom) }, hideDock && mobileStyles.bottomBarHidden]}
      >
        <View style={mobileStyles.grow}>
          <Text style={type.caption}>{isSelection ? "Selected products" : "Quotation total"}</Text>
          <Text testID="tiles-mobile-total" style={mobileStyles.dockTotal}>{isSelection ? itemCount : money(totals.grandTotal)}</Text>
        </View>
        <Button
          label={primaryAction.label} icon={primaryAction.icon} onPress={primaryAction.onPress}
          loading={primaryAction.loading} disabled={!!doc.busy || (primaryAction.label === "Save draft" && !doc.header.customerName.trim())}
          style={mobileStyles.primaryAction} testID={primaryAction.testID}
        />
      </View>

      <TilesProductPicker
        open={pickerRow !== null}
        onClose={() => setPickerRow(null)}
        onPick={(product, history) => pickerRow !== null && doc.applyProduct(pickerRow, product, history)}
        customerId={doc.customerId}
        allowChemicals={!isSelection}
      />
    </SafeAreaView>
  );
}

// Customer name field needs the same autocomplete-against-existing-customers
// behavior as the paper's CustomerNameField, styled for a full-width mobile
// TextField instead of an underlined paper cell.
function FormFieldCustomerName({ doc }: { doc: ReturnType<typeof useTilesDoc> }) {
  return <View style={{ zIndex: 200, gap: spacing.sm }}>
    <CustomerNameField value={doc.header.customerName} onChangeText={value => doc.setHeaderField("customerName", value)}
      customers={doc.customers} customerId={doc.customerId} onPickCustomer={doc.pickCustomer} onLookupActive={doc.setCustomerLookupActive}
      inputStyle={{ minHeight: 48, fontSize: 16, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: spacing.md }}
      testID="mobile-customer-name" />
  </View>;
}

const mobileStyles = StyleSheet.create({
  header: {
    flexDirection: "row", alignItems: "center", gap: spacing.sm,
    paddingHorizontal: spacing.md, paddingVertical: spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  grow: { flex: 1, minWidth: 0 },
  statusRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm },
  menuTrigger: {
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, borderRadius: radius.md,
    minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center",
  },
  addressInput: { minHeight: 48, textAlignVertical: "top" },
  sectionTitle: type.titleSm,
  savePill: {
    flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start",
    paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill,
    backgroundColor: colors.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },
  savePillText: { fontSize: 12, fontFamily: type.body.fontFamily, fontWeight: "600" },
  fieldStack: { gap: spacing.sm },
  fieldGrid: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", rowGap: spacing.sm, columnGap: 0 },
  halfField: { width: "49%", minWidth: 0 },
  fieldFull: { width: "100%" },
  sizeLoading: { minHeight: 46, paddingHorizontal: spacing.md, paddingVertical: 14, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, color: colors.onSurfaceMuted, fontSize: 13 },
  sizeValue: { minHeight: 46, paddingHorizontal: spacing.md, paddingVertical: 14, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, color: colors.onSurface, fontSize: 14 },
  sizeButton: { minHeight: 46, flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: spacing.md, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.brand, backgroundColor: colors.brandTint },
  sizeButtonText: { flex: 1, minWidth: 0, color: colors.onSurface, fontSize: 14, fontWeight: "600" },
  rowCard: {
    backgroundColor: colors.surface, borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    padding: spacing.md, gap: spacing.sm,
  },
  productHeader: { flexDirection: "row", alignItems: "flex-start", gap: spacing.md },
  productImage: {
    width: 88, minHeight: 44, flexShrink: 0, aspectRatio: TILE_IMAGE_ASPECT_RATIO, borderRadius: radius.md, backgroundColor: colors.surfaceSecondary,
    alignItems: "center", justifyContent: "center", overflow: "hidden",
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },
  rowHeading: { flex: 1, minWidth: 0, flexDirection: "row", gap: spacing.sm, alignItems: "flex-start" },
  rowTitleText: {
    fontSize: 16, lineHeight: 22, fontFamily: type.titleMd.fontFamily, fontWeight: "600",
    color: colors.onSurface, padding: 0,
  },
  rowTitleMeasure: { minHeight: 44, opacity: 0, ...(Platform.OS === "web" ? { overflowWrap: "anywhere" } : {}) },
  rowTitleInput: { ...StyleSheet.absoluteFillObject, textAlignVertical: "top",
    ...(Platform.OS === "web" ? { overflow: "hidden", overflowWrap: "anywhere", resize: "none" } : {}),
  },
  swapRow: { minHeight: 44, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 4 },
  swapLabel: { flexShrink: 1, fontSize: 12, color: colors.brand, fontWeight: "600" },
  selectBtn: {
    flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start",
    paddingVertical: 10, paddingHorizontal: 12, borderRadius: radius.md,
    backgroundColor: colors.brandTint, minHeight: 44,
  },
  selectLabel: { fontSize: 13, color: colors.brand, fontWeight: "600" },
  deleteBtn: {
    width: 44, height: 44, flexShrink: 0, borderRadius: radius.md, alignItems: "center", justifyContent: "center",
    backgroundColor: colors.surfaceSecondary,
  },
  summaryLine: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: spacing.sm, paddingVertical: 5 },
  summaryLabel: { flex: 1, minWidth: 0, fontSize: 13, color: colors.onSurfaceSecondary },
  summaryValue: { flexShrink: 1, minWidth: 0, fontSize: 13, color: colors.onSurface, fontVariant: ["tabular-nums"], textAlign: "right" },
  summaryBold: { fontWeight: "700", color: colors.onSurface, fontSize: 14 },
  bottomBar: {
    flexShrink: 0, flexDirection: "row", alignItems: "center", gap: spacing.sm,
    paddingHorizontal: spacing.md, paddingVertical: spacing.xs, backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },
  dockTotal: { ...type.bodyStrong, fontVariant: ["tabular-nums"] },
  primaryAction: { flexShrink: 1, maxWidth: "55%", minHeight: 44, paddingHorizontal: spacing.sm },
  bottomBarHidden: {
    opacity: 0, position: "absolute", top: "100%", left: 0, right: 0,
    ...(Platform.OS === "web" ? { visibility: "hidden" } as ViewStyle : {}),
  },
  suggestPanel: {
    marginTop: 8, zIndex: 300,
    backgroundColor: colors.surface, borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, overflow: "hidden",
    ...(Platform.OS === "web" ? { boxShadow: "0 10px 28px rgba(0,0,0,0.18)" } as any : {}),
  },
  suggestRow: { paddingHorizontal: 14, paddingVertical: 10, flexDirection: "row", justifyContent: "space-between", gap: 8 },
  suggestName: { fontSize: 13, fontWeight: "600", color: colors.onSurface, flexShrink: 1 },
  suggestPhone: { fontSize: 12, color: colors.onSurfaceSecondary, fontVariant: ["tabular-nums"] },
});

// ---------------------------------------------------------------------------
// Page shell — topbar with the action buttons + scrollable paper
// ---------------------------------------------------------------------------
export function TilesDocBuilder({ docType, initialProductId, initialQuotationId }: { docType: TilesDocType; initialProductId?: string | null; initialQuotationId?: string | null }) {
  const router = useRouter();
  const doc = useTilesDoc(docType, initialProductId, initialQuotationId);
  const { isPhone, isTablet } = useBp();
  const [workspaceWidth, setWorkspaceWidth] = useState(0);
  const isSelection = docType === "tiles_selection";
  const title = isSelection ? "Tiles Selection" : "Tiles Quotation";
  const { staff } = useAuth();
  const canDelete = useActionAccess("tiles", "delete", canManageDestructiveData(staff?.role));
  const canUpdate = useActionAccess("tiles", "update", !!staff && !["worker", "warehouse"].includes(staff.role));
  const canCreate = useActionAccess("tiles", "create", !!staff && !["worker", "warehouse"].includes(staff.role));
  const canEditPricing = doc.docId ? canUpdate : canCreate;
  const canMarkSent = canUpdate && !isSelection && doc.status === "draft" && !!doc.docId && doc.rows.some(row => row.productId);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const currentDeleteId = doc.deleteIdentity;
  const confirmDelete = () => { if (doc.hasDraft && canDelete && !doc.busy) setDeleteTargetId(currentDeleteId); };

  // Device width is not the usable document width: the admin sidebar/rail
  // occupies part of the viewport. Do not mount an 820px paper unless the
  // actual workspace can contain it plus its gutters; otherwise use the
  // reflowed editor and avoid a nested horizontal scroll.
  const useResponsiveEditor = isPhone
    || isTablet
    || (workspaceWidth > 0 && workspaceWidth < PAPER_W + spacing.lg + 64);

  // Keep this measured host mounted across restore/error/retry. Replacing
  // it with an unmeasured loading View can leave the hydrated tablet editor
  // at width zero, permanently selecting its one-column phone geometry.
  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0 }} onLayout={(event) => setWorkspaceWidth(event.nativeEvent.layout.width)}>
      <ConfirmDialog visible={!!deleteTargetId && deleteTargetId === currentDeleteId} onClose={() => { if (doc.busy !== "delete") setDeleteTargetId(null); }}
        onConfirm={() => { if (deleteTargetId === currentDeleteId && canDelete) void doc.deleteDocument().then(deleted => { if (deleted) setDeleteTargetId(null); }); }}
        title={`Delete this ${isSelection ? "selection" : "quotation"}?`}
        description={doc.docId ? "Linked follow-ups and unpaid payment records will be removed. Completed payments and purchase orders are protected." : "The draft saved on this device will be removed."}
        confirmLabel="Delete" tone="danger" loading={doc.busy === "delete"} testID="confirm-delete-tiles-document" />
      {doc.followupError ? <View style={{ padding: spacing.md, gap: spacing.sm, backgroundColor: colors.surface }}>
        <Text style={type.body}>{doc.followupError}</Text>
        <Button label="Retry follow-up" onPress={doc.retryFollowup} variant="secondary" testID="tiles-retry-followup" />
      </View> : null}
      {doc.recoveryDraft ? <View style={{ padding: spacing.md, gap: spacing.sm, backgroundColor: colors.surface }}>
        <Text style={type.body}>Unsaved tile changes were recovered. Restore them to continue; newer saved changes will be protected.</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
          <Button label="Restore draft" onPress={doc.recoverDraft} loading={doc.busy === "recover"} testID="tiles-restore-local-draft" />
          <Button label="Discard recovered draft" onPress={doc.dismissRecovery} variant="secondary" disabled={!!doc.busy} testID="tiles-discard-local-draft" />
        </View>
      </View> : null}
      {doc.loading ? (
        <View accessibilityLabel="Loading tile document" style={{ flex: 1, alignItems: "center", justifyContent: "center" }}><ActivityIndicator color={colors.brand} /></View>
      ) : doc.restoreError ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: spacing.xl, gap: spacing.md }}>
          <Feather name="alert-circle" size={28} color={colors.error} />
          <Text style={[type.titleMd, { textAlign: "center" }]}>Couldn&apos;t open this tile document</Text>
          <Text style={{ color: colors.onSurfaceSecondary, textAlign: "center" }}>{doc.restoreError}</Text>
          <View style={{ flexDirection: "row", gap: spacing.sm }}>
            <ActionBtn label="Back" icon="chevron-left" onPress={() => router.replace("/(admin)/tiles" as any)} testID="tiles-restore-back" />
            <ActionBtn label="Retry" icon="refresh-cw" primary onPress={doc.retryRestore} testID="tiles-restore-retry" />
          </View>
        </View>
      ) : <>
      <WhatsAppQuotationSheet draft={doc.whatsappDraft} onClose={doc.closeWhatsApp} onSent={() => void doc.reloadSentStatus()} />
      <MarkQuotationSentSheet visible={doc.markSentOpen} error={doc.markSentError} saving={doc.busy === "mark-sent"}
        onClose={doc.closeMarkSent} onConfirm={followupDays => void doc.markSent(followupDays)} />
      {doc.customerReview ? <CustomerIdentityChoice name={doc.customerReview.name} phone={doc.customerReview.phone}
        prefetched={doc.customerReview.matches} onClose={doc.cancelCustomerReview}
        onSelect={doc.confirmCustomerReview} onSeparate={() => doc.confirmCustomerReview()} /> : null}
      {useResponsiveEditor ? <MobileTilesEditor docType={docType} doc={doc} router={router} onDelete={confirmDelete} canDelete={canDelete} canMarkSent={canMarkSent} workspaceWidth={workspaceWidth} canEditPricing={canEditPricing} /> : (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.surfaceSecondary }} edges={["top"]}>
      <View style={shellStyles.topbar}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
          <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.replace("/(admin)/tiles" as any)} hitSlop={10} style={shellStyles.backBtn} testID="tiles-back">
            <Feather name="chevron-left" size={20} color={colors.onSurface} />
          </Pressable>
          <View style={{ minWidth: 0, flex: 1 }}>
            <Text style={type.overline}>Ground Floor · Tiles</Text>
            <Text style={[type.titleMd, { marginTop: 1 }]} numberOfLines={1}>
              {title}{doc.docNumberServer ? `  ·  ${doc.docNumberServer}` : ""}
            </Text>
            {!isSelection ? <Text style={type.caption} testID="tiles-quotation-status">{tilesStageLabel(docType, doc.status)}</Text> : null}
            {doc.customerCompleted ? <Text testID="quotation-customer-completed" style={[type.caption, { color: colors.success }]}>100% completed</Text> : null}
          </View>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: "flex-end", flexShrink: 1 }}>
          {doc.workflowAction ? (
            <ActionBtn
              label={doc.workflowAction.label}
              icon={doc.workflowAction.kind === "move_to_quotation" ? "arrow-right-circle" : "check-circle"}
              onPress={doc.runWorkflowAction}
              loading={doc.busy === "workflow"}
              testID="tiles-workflow-action"
            />
          ) : null}
          {canMarkSent ? <ActionBtn label="Mark as sent" icon="check" onPress={doc.openMarkSent}
            loading={doc.busy === "mark-sent"} testID="tiles-mark-sent" /> : null}
          <ActionBtn label="Share PDF" icon="message-circle" onPress={doc.prepareWhatsApp} loading={doc.busy === "whatsapp"} testID="tiles-whatsapp-draft" />
          {!isSelection ? <ActionBtn label="Download Excel" icon="download" onPress={doc.generateExcel} loading={doc.busy === "excel"} testID="tiles-download-excel" /> : null}
          <ActionBtn
            label={isSelection ? "Generate selection PDF" : "Generate quotation PDF"}
            icon="file-text"
            primary
            onPress={doc.generatePdf}
            loading={doc.busy === "pdf"}
            testID="tiles-generate-pdf"
          />
          {!isSelection ? (
            <ActionBtn label="Place Order" icon="shopping-cart" onPress={doc.placeOrder} loading={doc.busy === "order"} testID="tiles-place-order" />
          ) : null}
          {doc.hasDraft && canDelete ? <ActionBtn label={doc.docId ? "Delete" : "Discard draft"} icon="trash-2" onPress={confirmDelete} loading={doc.busy === "delete"} testID="tiles-delete" /> : null}
        </View>
      </View>

      {doc.loading ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
          <ActivityIndicator color={colors.brand} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={{ flexGrow: 1, paddingHorizontal: spacing.lg, paddingVertical: spacing.lg, paddingBottom: 80 }}>
          <SaveStatusPill state={doc.saveState} onRetry={() => void doc.retrySave()} />
          {doc.workflowError ? <Text role="alert" style={{ color: colors.error }}>{doc.workflowError}</Text> : null}
          {isSelection ? <SelectionPaper {...doc} /> : <QuotationPaper {...doc} canEditPricing={canEditPricing} />}
        </ScrollView>
      )}
    </SafeAreaView>
      )}
      </>}
    </View>
  );
}

function ActionBtn({
  label, icon, onPress, primary, loading, testID,
}: {
  label: string; icon: any; onPress: () => void; primary?: boolean; loading?: boolean; testID?: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!loading, busy: !!loading }}
      onPress={onPress}
      disabled={loading}
      testID={testID}
      style={({ pressed }) => [
        shellStyles.actionBtn,
        primary && { backgroundColor: colors.brand, borderColor: colors.brand },
        { opacity: pressed || loading ? 0.75 : 1 },
      ]}
    >
      {loading
        ? <ActivityIndicator size="small" color={primary ? "#fff" : colors.brand} />
        : <Feather name={icon} size={13} color={primary ? "#fff" : colors.onSurface} />}
      <Text style={[shellStyles.actionLabel, primary && { color: "#fff" }]}>{label}</Text>
    </Pressable>
  );
}

const shellStyles = StyleSheet.create({
  topbar: {
    flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between",
    paddingHorizontal: spacing.lg, paddingVertical: 10, gap: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  backBtn: {
    width: 44, height: 44, borderRadius: radius.md, alignItems: "center", justifyContent: "center",
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, backgroundColor: colors.surface,
  },
  actionBtn: {
    flexDirection: "row", alignItems: "center", gap: 6,
    paddingHorizontal: 12, height: 44, borderRadius: radius.md,
    borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface,
  },
  actionLabel: { fontSize: 13, fontFamily: type.titleMd.fontFamily, fontWeight: "600", color: colors.onSurface },
});
