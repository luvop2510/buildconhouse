// Shared types for the Quotation Builder.
// Kept isolated so components can depend on these without touching the context.
import type { CatalogEntry } from "../../../services/catalogService";
import type { ReferenceContact } from "@/src/components/salesData/ReferencesModel";

export type ConcealedPart = {
  sku: string; product_id?: string | null; name?: string | null;
  description?: string | null; unit_price?: number | null; mrp?: number | null;
  image?: string | null; qty?: number | null;
};

export type MustBuyAccessory = ConcealedPart & {
  product_id: string;
  name: string;
  unit_price: number;
  category_id?: string | null;
  finish?: string | null;
};

export type MustBuyGroup = {
  label: string;
  skus: string[];
  options: MustBuyAccessory[];
  unresolved: string[];
};

export type ProductConfigurationOption = {
  id: string; sku: string; label: string; price: number; mrp: number;
  finish?: string | null; image?: string | null;
};

export type ProductVariant = {
  sku: string; name?: string | null; finish?: string | null; finish_code?: string | null; size?: string | null;
  /** `colour` is the catalog API spelling; `color` remains for old clients. */
  colour?: string | null; color?: string | null; variant_label?: string | null;
  mrp: number; price: number; stock?: number;
  catalog_mrp_override?: boolean;
  catalog_mrp_only_override?: boolean;
  price_unknown?: boolean;
  listing_id?: string | null;
  dimensions?: string | null; material?: string | null; warranty?: string | null;
  dimension_image_urls?: string[]; seat_cover_image_urls?: string[];
  exclude_dimension?: boolean;
  specs?: Record<string, any> | null; description?: string | null;
  // Populated dynamically by the backend from family-sibling products —
  // lets a finish/colour chip switch the main image, not just the price.
  id?: string | null; image?: string | null;
  image_candidates?: string[];
  product_image_is_fallback?: boolean;
  concealed_part?: ConcealedPart | null;
  concealed_part_options?: MustBuyAccessory[];
  must_buy_unresolved?: string[];
  must_buy_skus?: string[];
  must_buy_groups?: MustBuyGroup[];
  series?: string | null;
  configuration_options?: ProductConfigurationOption[];
};

export type Product = {
  id: string; name: string; sku: string; price: number; mrp: number;
  catalog_mrp_override?: boolean;
  catalog_mrp_only_override?: boolean;
  price_unknown?: boolean; listing_id?: string | null;
  catalog_entry?: CatalogEntry | null; catalog_entries?: CatalogEntry[];
  finish?: string | null; finish_code?: string | null; variant_label?: string | null;
  colour?: string | null; size?: string | null; material?: string | null;
  images: string[]; category_id: string; brand_id: string;
  variants?: ProductVariant[];
  family_variants?: ProductVariant[];
  /** Server-derived, family-level tile sizing metadata. Unlike `variants`,
   * this is complete even when the compact sibling preview is capped. */
  available_sizes?: string[];
  size_count?: number;
  // Real media pipeline fields (Supabase-backed) — `images` above is kept in
  // sync with these server-side, but components should prefer
  // `productImageList()` which reads all three consistently.
  hero_image_url?: string | null;
  product_image_urls?: string[] | null;
  product_image_is_fallback?: boolean;
  gallery?: {
    url: string; role?: string; source_type?: string; quality?: string; family_key?: string | null;
    width?: number | null; height?: number | null; is_primary?: boolean; catalogue_image?: boolean;
  }[] | null;
  // Optional metadata used by the Assistant (family, brand name, series, stock).
  family_key?: string | null;
  brand_name?: string | null;
  series?: string | null;
  collection?: string | null;
  subcategory?: string | null;
  stock?: number | null;
  description?: string | null;
  dimensions?: string | null;
  dimension_image_urls?: string[];
  seat_cover_image_urls?: string[];
  warranty?: string | null;
  specs?: Record<string, any> | null;
  // V4 ranking / badge signals (populated by /products endpoint).
  popular?: boolean;
  frequently_used?: boolean;
  recently_used?: boolean;
  usage_count?: number;
  my_usage_count?: number;
  is_custom?: boolean;
  /** Persisted once on a product and expanded whenever this SKU is quoted. */
  concealed_part?: ConcealedPart | null;
  concealed_part_options?: MustBuyAccessory[];
  must_buy_unresolved?: string[];
  must_buy_skus?: string[];
  must_buy_groups?: MustBuyGroup[];
  /** Same-finish WC choices such as With bidet / Without bidet. */
  configuration_options?: ProductConfigurationOption[];
};

export type Brand = { id: string; name: string; slug?: string; product_count?: number };

export type Category = { id: string; name: string; product_count?: number; brand_id?: string | null };

export type Customer = {
  id: string; name: string; company?: string | null; email?: string | null; phone?: string | null; address?: string | null;
  property_name?: string | null; city?: string | null;
  referrer_id?: string | null; referrer_name?: string | null; referrer_company?: string | null;
  referrer_type?: "architect" | "interior_designer" | null;
};

export type Referrer = ReferenceContact & { customers_acquired?: number | null };

// V4 header fields — captured on the topbar so the salesperson never leaves the workspace.
export type QuotationHeader = {
  projectName: string;
  phone: string;
  /** Frozen per-quotation delivery/site address, independent of the customer profile. */
  address: string;
  referenceSource: string;
  referrerType: "architect" | "interior_designer" | null;
  referrerId: string | null;
  referrerName: string;
};

export type RecentQuotation = {
  customer_outcome?: "won" | "lost" | null;
  id: string; number: string;
  customer_id?: string | null; customer_name?: string | null;
  project_name?: string | null; phone?: string | null;
  grand_total: number; status: string;
  revision_count: number;
  updated_at?: string | null; created_at?: string | null;
};

export type Line = {
  id: string; product_id: string; sku: string; name: string; image?: string | null;
  image_candidates?: string[];
  category_id?: string | null; room?: string; area?: string | null;
  qty: number; unit_price: number; mrp?: number | null;
  discount_pct: number | null;
  description?: string | null; notes?: string | null;
  dimension?: string | null; exclude_dimension?: boolean;
  finish?: string | null;
  family_key?: string | null;
  godown_stock_id?: string | null; godown_allocation_id?: string | null;
  godown_source_customer_name?: string | null; godown_source_purchased_at?: string | null;
  godown_transferred_at?: string | null; godown_allocated_at?: string | null;
  /** Catalog-controlled line automatically supplied with a selected parent. */
  included_for_line_id?: string | null;
  included_qty_per_parent?: number | null;
  included_part_role?: "seat_cover" | null;
  availability?: "Coming Soon" | null;
};

export type SaveState = "idle" | "saving" | "saved" | "error";

// Room-level discount — either a flat percentage off every line in the room,
// or a fixed rupee amount off the room's subtotal (allocated proportionally
// across its lines for itemised display). Product-level overrides always
// win over this; this in turn always wins over category/project discounts.
export type RoomDiscount = { type: "percent" | "amount"; value: number };

// One immutable snapshot of everything the user can undo.
export type BuilderState = {
  customerId: string | null;
  header: QuotationHeader;
  lines: Line[];
  rooms: string[];
  collapsedRooms: Record<string, boolean>;
  activeRoom: string;
  notes: string;
  projectDiscount: number;
  categoryDiscounts: Record<string, number>;
  roomDiscounts: Record<string, RoomDiscount>;
};

// Flat row model for the receipt DnD list (mixes room headers + lines).
export type BuilderRow =
  | { kind: "room-header"; id: string; roomName: string; itemCount: number; subtotal: number; roomDiscount: RoomDiscount | null }
  | { kind: "line"; id: string; line: Line };

// Sheet state descriptors.
export type DiscountSheetState =
  | null
  | { kind: "project" }
  | { kind: "category"; category_id: string }
  | { kind: "line"; line_id: string }
  | { kind: "room"; room: string };

export type RoomSheetState =
  | null
  | { kind: "add" }
  | { kind: "rename"; name: string };

export type DescSheetState = null | { line_id: string };

export type SwapSheetState = null | { line_id: string; product_id: string };

export type PickerTab = "search" | "recent" | "frequent";

export const DEFAULT_ROOMS = [
  "Master Bath", "Powder Room", "Guest Bath", "Kitchen", "Utility", "Living", "Study",
];

export const INITIAL_BUILDER_STATE: BuilderState = {
  customerId: null,
  header: { projectName: "", phone: "", address: "", referenceSource: "", referrerType: null, referrerId: null, referrerName: "" },
  lines: [],
  rooms: [DEFAULT_ROOMS[0]],
  collapsedRooms: {},
  activeRoom: DEFAULT_ROOMS[0],
  notes: "",
  projectDiscount: 0,
  categoryDiscounts: {},
  roomDiscounts: {},
};
