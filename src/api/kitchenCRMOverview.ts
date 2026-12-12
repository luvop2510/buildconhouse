import { api, subscribeApiCacheInvalidation } from "@/src/api/client";
import type { KitchenCustomer, KitchenStage } from "@/src/api/kitchenProjects";
import { KITCHEN_FLOOR_ID } from "@/src/constants/floors";
import { useEffect, useState } from "react";

export type KitchenCRMHistoryEntry = {
  id: string;
  type: string;
  title: string;
  note?: string | null;
  at?: string | null;
  discussion_date?: string | null;
  actor_name?: string | null;
};

type KitchenImportSummary = {
  customers: number;
  interiors: number;
  combined: number;
};

export type KitchenInterestCounts = Record<"Hot" | "Warm" | "Cold" | "Final" | "Unrated", number>;
export type KitchenCRMOverview = {
  allowed_stages?: KitchenStage[];
  pipelines: Partial<Record<"lead" | "visit", KitchenInterestCounts>>;
  recent?: (KitchenCRMHistoryEntry & { project_id: string; customer_name: string })[];
  import_summary?: KitchenImportSummary | null;
  stages_to_confirm?: number | null;
};

export type KitchenCRMDetails = Record<
  "project_site" | "city" | "lead_date" | "first_showroom_visit" | "source" |
  "interior" | "budget" | "kitchen_preference" | "site_address" | "original_lead_status" | "stage_basis",
  string | null
> & { enquiry_notes?: string | null };

export type KitchenCRMProject = {
  id: string;
  reference: string;
  customer: KitchenCustomer;
  stage: KitchenStage;
  project_type?: string | null;
  interest_status?: string | null;
  showroom_visits: number;
  version: number;
  permissions: { can_update: boolean; can_edit_details?: boolean; can_edit_lead?: boolean; can_edit_budget?: boolean };
  referrer_id?: string | null;
  referrer_name?: string | null;
  referrer_type?: "architect" | "interior_designer" | null;
  referrer_company?: string | null;
  details: KitchenCRMDetails;
  history: KitchenCRMHistoryEntry[];
};

const endpoint = "/kitchen-projects/crm";
export const kitchenCRMOverviewApi = {
  overview: (signal?: AbortSignal) =>
    api.get<KitchenCRMOverview>(`${endpoint}/overview`, { floorId: KITCHEN_FLOOR_ID, signal, cacheMs: 0 }),
  project: (id: string, signal?: AbortSignal) =>
    api.get<KitchenCRMProject>(`${endpoint}/projects/${encodeURIComponent(id)}`, { floorId: KITCHEN_FLOOR_ID, signal, cacheMs: 0 }),
};

export function useKitchenCRMRevision(enabled = true) {
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    return subscribeApiCacheInvalidation(() => setRevision(value => value + 1));
  }, [enabled]);
  return revision;
}
