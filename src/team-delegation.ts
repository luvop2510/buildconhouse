const KITCHEN_STAGE_NAMES = ["lead", "visit", "cad", "design", "quotation", "order", "production", "installation", "completed"] as const;
export type GrantAction = "view" | "create" | "update" | "delete" | "export" | "pdf_choose" | "pdf_open" | "pdf_download";
export type DelegationFloor = { id: string; name: string };
export type DelegationResource = {
  key: string; label: string; actions: GrantAction[]; floor_ids: string[]; description?: string; retired?: boolean; assignable_floor_ids?: string[];
};
export type DelegationGrant = { resource: string; actions: GrantAction[]; floor_id: string };
export type DelegationState = { floorIds: string[]; grants: DelegationGrant[] };
export type DelegationCatalog = {
  resources: DelegationResource[];
  action_descriptions: Record<GrantAction, string>;
};

export const ACTION_LABELS: Record<GrantAction, string> = {
  view: "View", create: "Create", update: "Edit", delete: "Delete", export: "Export",
  pdf_choose: "Choose PDF", pdf_open: "Open PDF", pdf_download: "Download PDF",
};
export const ACTION_ORDER: GrantAction[] = ["view", "create", "update", "delete", "export", "pdf_choose", "pdf_open", "pdf_download"];

/** Block saving when a partial server response could silently discard access. */
export function isDelegationCatalog(value: unknown, floors: DelegationFloor[]): value is DelegationCatalog {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<DelegationCatalog>;
  if (!Array.isArray(candidate.resources) || candidate.resources.length === 0 || !candidate.action_descriptions) return false;
  const floorIds = new Set(floors.map((floor) => floor.id));
  const keys = new Set<string>();
  return candidate.resources.every((resource) => {
    if (!resource || typeof resource.key !== "string" || !resource.key || keys.has(resource.key)
      || typeof resource.label !== "string" || !resource.label.trim()
      || !Array.isArray(resource.floor_ids) || resource.floor_ids.some((floor) => !floorIds.has(floor))
      || (resource.assignable_floor_ids !== undefined && (!Array.isArray(resource.assignable_floor_ids)
        || resource.assignable_floor_ids.some((floor) => !resource.floor_ids.includes(floor))))
      || !Array.isArray(resource.actions) || !resource.actions.includes("view")
      || resource.actions.some((action) => !ACTION_ORDER.includes(action)
        || typeof candidate.action_descriptions?.[action] !== "string" || !candidate.action_descriptions[action].trim())) return false;
    keys.add(resource.key);
    return true;
  });
}

export function toggleFloor(state: DelegationState, floorId: string, enabled: boolean): DelegationState {
  return {
    floorIds: enabled ? [...new Set([...state.floorIds, floorId])] : state.floorIds.filter((id) => id !== floorId),
    // Turning a floor back on starts with no pages: revocation is explicit.
    grants: enabled ? state.grants : state.grants.filter((grant) => grant.floor_id !== floorId),
  };
}

export function togglePage(state: DelegationState, floorId: string, resource: DelegationResource, enabled: boolean): DelegationState {
  if (!state.floorIds.includes(floorId) || !resource.floor_ids.includes(floorId)) return state;
  if (enabled && (resource.retired || !isResourceAssignable(resource, floorId))) return state;
  if (enabled && state.grants.some((grant) => grant.floor_id === floorId && grant.resource === resource.key)) return state;
  const grants = state.grants.filter((grant) => grant.floor_id !== floorId || grant.resource !== resource.key);
  return { ...state, grants: enabled ? [...grants, { floor_id: floorId, resource: resource.key, actions: ["view"] }] : grants };
}

export function toggleAction(state: DelegationState, floorId: string, resource: DelegationResource, action: GrantAction, enabled: boolean): DelegationState {
  if (!isResourceAssignable(resource, floorId) || action === "view" || !resource.actions.includes(action) || !state.floorIds.includes(floorId) || !resource.floor_ids.includes(floorId)) return state;
  return { ...state, grants: state.grants.map((grant) => {
    if (grant.floor_id !== floorId || grant.resource !== resource.key) return grant;
    const selected = enabled ? [...new Set([...grant.actions, "view" as const, action])] : grant.actions.filter((value) => value !== action);
    return { ...grant, actions: ACTION_ORDER.filter((value) => selected.includes(value)) };
  }) };
}

/** Expand historical all-floor grants, then keep only supported, enabled pages. */
export function loadDelegation(floorIds: string[], grants: { resource: string; actions: GrantAction[]; floor_id?: string | null }[], resources: DelegationResource[]): DelegationState {
  const selected: DelegationGrant[] = [];
  for (const resource of resources) {
    for (const floorId of [...new Set(floorIds)]) {
      if (!resource.floor_ids.includes(floorId)) continue;
      const matching = grants.filter((grant) => grant.resource === resource.key && (!grant.floor_id || grant.floor_id === floorId));
      const actions = ACTION_ORDER.filter((action) => resource.actions.includes(action) && matching.some((grant) => grant.actions.includes(action)));
      if (actions.length) selected.push({ resource: resource.key, floor_id: floorId, actions: [...new Set(["view" as const, ...actions])] });
    }
  }
  return { floorIds: [...new Set(floorIds)], grants: selected };
}

export function hasGrantAccess(grants: { resource: string; actions: string[]; floor_id?: string | null }[] | undefined, floorId: string, resource: string, action = "view"): boolean {
  if (!floorId) return false;
  const kitchenStages = KITCHEN_STAGE_NAMES.map(stage => `kitchen_${stage}`);
  return Boolean(grants?.some((grant) => {
    const resourceMatches = grant.resource === resource || floorId === "second-floor" && (
      resource === "kitchen_projects" && kitchenStages.includes(grant.resource)
      || kitchenStages.includes(resource) && grant.resource === "kitchen_projects"
    );
    return resourceMatches && (!grant.floor_id || grant.floor_id === floorId) && grant.actions.includes(action);
  }));
}

/** Resolve notebook floor params before access checks and floor switching. */
export function resolveFloorRouteSegments(segments: string[], floor: unknown): string[] {
  if (!segments.includes("notebook") || (floor !== "kitchen" && floor !== "furniture")) return segments;
  return segments.map((part) => part === "[floor]" ? floor : part);
}

/** A layout group alone is not the destination page during router hydration. */
export function hasRouteDestination(segments: string[]): boolean {
  return segments.some((part) => !part.startsWith("("));
}

/** Only these exact account screens can work without a business floor. */
export function isPersonalAccountRoute(segments: string[]): boolean {
  const pages = segments.filter((part) => !part.startsWith("("));
  return pages.length === 1 && ["access", "settings", "settings-password", "settings-mfa", "settings-privacy", "settings-terms"].includes(pages[0]);
}

/** Kitchen keeps its stage navigation while opening the linked customer's editor. */
export function isCustomerEditorRoute(segments: string[]): boolean {
  const pages = segments.filter((part) => !part.startsWith("("));
  return pages.length === 3 && pages[0] === "customers" && pages[1] !== "new" && pages[2] === "edit";
}

export function personalAccountPath(pathname: string | undefined): string | null {
  if (!pathname) return null;
  const segments = pathname.split("/").filter(Boolean);
  return isPersonalAccountRoute(segments) ? `/${segments.filter((part) => !part.startsWith("("))[0]}` : null;
}

export const CATALOGUE_MANAGEMENT_ROUTE = "settings-catalogue-management";

export function moduleForRoute(segments: string[]): string | null {
  if (segments.includes(CATALOGUE_MANAGEMENT_ROUTE)) return "catalogue-management";
  if (isPersonalAccountRoute(segments) || segments.includes("customer-profile")) return null;
  if (segments.includes("notebook")) {
    if (segments.includes("furniture-quotations")) return "furniture-quotations";
    if (segments.includes("quotation-follow-up") || segments.includes("quotation")) return "followups";
    if (segments.includes("kitchen")) return "walkins";
    if (segments.includes("furniture")) return "walkins";
  }
  if (segments.includes("kitchen") && !segments.includes("notebook")) {
    const stage = segments[segments.indexOf("stages") + 1];
    return segments.includes("stages") && KITCHEN_STAGE_NAMES.some(candidate => candidate === stage) ? `kitchen-${stage}` : "kitchen-projects";
  }
  if (segments.includes("tiles")) return segments.includes("orders") ? "orders" : "tiles";
  for (const module of ["payments", "payments-list", "quotations", "catalog", "customers", "purchases", "godown-stock", "followups", "notifications", "walkins", "dashboard", "sales-data"]) {
    if (segments.includes(module)) return module;
  }
  if (segments.includes("purchases-completed") || segments.includes("purchase-orders")) return "purchases";
  if (segments.includes("sanitary-sales") || segments.includes("reports")) return "sales-data";
  return "restricted";
}

/** Catalog visibility must never delete saved compatibility grants. */
export function isResourceAssignable(resource: DelegationResource, floorId: string): boolean {
  if (floorId === "second-floor" && !resource.key.startsWith("catalogue_") && resource.key !== "kitchen_restricted" && resource.key !== "kitchen_projects" && resource.key !== "kitchen_customer_delete" && resource.key !== "customer_delete" && resource.key !== "customer_merge" && !KITCHEN_STAGE_NAMES.some(stage => resource.key === `kitchen_${stage}`)) return false;
  return !resource.retired && (resource.assignable_floor_ids ?? resource.floor_ids).includes(floorId);
}

export function delegationPagesForFloor(resources: DelegationResource[], grants: DelegationGrant[], floorId: string): DelegationResource[] {
  return resources.filter((resource) => resource.key !== "kitchen_restricted" && resource.floor_ids.includes(floorId) &&
    (isResourceAssignable(resource, floorId) || grants.some((grant) => grant.floor_id === floorId && grant.resource === resource.key)));
}

/** Navigation labels are the current page inventory; grants keep stable API keys. */
export function delegationPageLabels(resource: string, floorId: string, navigation: { href: string; label: string; floors?: string[]; roles?: string[] }[]): string[] {
  return [...new Set(navigation.filter((page) => {
    if (page.floors && !page.floors.includes(floorId) || page.roles?.length) return false;
    const module = moduleForRoute(page.href.split("/").filter(Boolean));
    return resource === "kitchen_projects" ? Boolean(module?.startsWith("kitchen-")) : (module === "payments-list" ? "payments" : module?.replaceAll("-", "_")) === resource;
  }).map((page) => page.label))];
}
