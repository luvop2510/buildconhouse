const KITCHEN_STAGE_NAMES = ["lead", "visit", "cad", "design", "quotation", "order", "production", "installation", "completed"] as const;
export type AccessProfile =
  | "ground_tile_quotations_followups"
  | "ground_payments_dispatches"
  | "sanitary_quotations_followups"
  | "sanitary_purchases";

export type PersonalGrant = { resource: string; actions: string[]; floor_id?: string | null };

export function isCatalogueWorkspaceGrant(resource: string): boolean {
  return resource.startsWith("catalogue_") && resource !== "catalogue_products_delete";
}

export const PROFILE_PROVISIONING: Record<AccessProfile, {
  label: string;
  description: string;
  floorId: string;
  minimumRole: "sales" | "accounts" | "purchase";
}> = {
  ground_tile_quotations_followups: {
    label: "Ground Floor · Tile Quotations & Follow-ups",
    description: "Tiles, quotations, follow-ups, and read-only customer delivery status.",
    floorId: "ground-floor",
    minimumRole: "sales",
  },
  ground_payments_dispatches: {
    label: "Ground Floor · Payments & Dispatches",
    description: "Ground Floor payments and tile dispatch workflow.",
    floorId: "ground-floor",
    minimumRole: "accounts",
  },
  sanitary_quotations_followups: {
    label: "Sanitary Bathroom · Quotations & Follow-ups",
    description: "Sanitary quotations and customer follow-ups.",
    floorId: "first-floor",
    minimumRole: "sales",
  },
  sanitary_purchases: {
    label: "Sanitary Bathroom · Purchases",
    description: "Sanitary purchase orders, suppliers, and purchase tracking.",
    floorId: "first-floor",
    minimumRole: "purchase",
  },
};

export const PROFILE_MODULES: Record<AccessProfile, Set<string>> = {
  // Customer delivery lookup is read-only and routes directly to that
  // customer's Ground Floor order statuses. It is not general CRM access.
  ground_tile_quotations_followups: new Set(["tiles", "followups", "customers"]),
  ground_payments_dispatches: new Set(["payments", "orders"]),
  sanitary_quotations_followups: new Set(["quotations", "followups"]),
  sanitary_purchases: new Set(["purchases"]),
};

export function staffLandingPath(profile?: AccessProfile | null, grants?: PersonalGrant[], floorId?: string): string {
  const routeByResource: Record<string, string> = {
      payments: "/(admin)/payments", quotations: "/(admin)/quotations", catalog: "/(admin)/catalog",
      customers: "/(admin)/customers", purchases: "/(admin)/purchases", followups: "/(admin)/followups",
      orders: "/(admin)/tiles/orders", walkins: "/(admin)/walkins", dashboard: "/(admin)/dashboard",
      tiles: "/(admin)/tiles", godown_stock: "/(admin)/godown-stock",
      kitchen_projects: "/(admin)/kitchen",
      ...Object.fromEntries(KITCHEN_STAGE_NAMES.map(stage => [`kitchen_${stage}`, `/(admin)/kitchen/stages/${stage === "production" ? "order" : stage}`])),
      furniture_quotations: "/(admin)/notebook/furniture-quotations",
  };
  // Legacy stage-specific notebook grants do not authorize the replacement
  // shared registers. Choose a supported page, or the stable account access
  // screen, so a retired-only account never redirects to its own denial.
  const supportedFloors: Record<string, string[]> = {
    quotations: ["first-floor"], purchases: ["first-floor"], godown_stock: ["first-floor"],
    catalog: ["ground-floor", "first-floor"], tiles: ["ground-floor"], orders: ["ground-floor"],
    kitchen_projects: ["second-floor"],
    furniture_quotations: ["third-floor"],
  };
  const permitted = grants?.find((grant) => {
    if ((floorId || grant.floor_id) === "second-floor" && grant.resource !== "kitchen_projects" && !KITCHEN_STAGE_NAMES.some(stage => grant.resource === `kitchen_${stage}`)) return false;
    if (KITCHEN_STAGE_NAMES.some(stage => grant.resource === `kitchen_${stage}`) && (floorId || grant.floor_id) !== "second-floor") return false;
    if (!routeByResource[grant.resource] || !grant.actions.includes("view") || (floorId && grant.floor_id && grant.floor_id !== floorId)) return false;
    const targetFloor = floorId || grant.floor_id;
    return !targetFloor || !supportedFloors[grant.resource] || supportedFloors[grant.resource].includes(targetFloor);
  });
  if (permitted) return routeByResource[permitted.resource];
  if (grants?.some(grant => grant.floor_id && (!floorId || grant.floor_id === floorId)
    && isCatalogueWorkspaceGrant(grant.resource))) return "/(admin)/settings-catalogue-management";
  if (grants !== undefined) return "/(admin)/access";
  switch (profile) {
    case "ground_tile_quotations_followups": return "/(admin)/tiles";
    case "ground_payments_dispatches": return "/(admin)/payments";
    case "sanitary_quotations_followups": return "/(admin)/quotations";
    case "sanitary_purchases": return "/(admin)/purchases";
    default: return "/(admin)/dashboard";
  }
}
