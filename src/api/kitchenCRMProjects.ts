import { api } from "@/src/api/client";
import { KITCHEN_FLOOR_ID } from "@/src/constants/floors";
import type { KitchenCustomer, KitchenInterest, KitchenProject, KitchenStage } from "./kitchenProjects";

export type KitchenFollowupTab = "today" | "overdue" | "upcoming" | "no_date" | "completed" | "all";

export type KitchenCRMProjectRow = Pick<KitchenProject, "id" | "reference" | "customer_id" | "stage" | "version" | "interest_status" | "previous_active_stage" | "restore_stages" | "lifecycle_status"> & {
  customer: Pick<KitchenCustomer, "id" | "name" | "phone" | "city" | "property_name">;
  project_name?: string | null;
  project_type?: string | null;
  interior_name?: string | null;
  permissions?: { can_update: boolean; can_restore?: boolean };
};

export type KitchenCRMProjectFilters = {
  stage?: KitchenStage;
  lost?: boolean;
  duplicate_review?: "pending";
  stages_to_confirm?: boolean;
  search?: string;
  city?: string;
  interior?: string;
  interest?: KitchenInterest;
  direction?: "asc" | "desc";
  date_from?: string;
  date_to?: string;
  followup?: KitchenFollowupTab;
  page: number;
  limit: number;
};

export type KitchenCRMProjectPage = {
  rows: KitchenCRMProjectRow[];
  total: number;
  page: number;
  limit: number;
  cities: string[];
  interiors: { id: string; name: string }[];
  date_label: string;
  followup_counts?: Record<KitchenFollowupTab, number>;
};

export function listKitchenCRMProjects(filters: KitchenCRMProjectFilters, signal?: AbortSignal) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value !== undefined && value !== "") query.set(key, String(value));
  }
  return api.get<KitchenCRMProjectPage>(`/kitchen-projects/crm/projects?${query}`, { floorId: KITCHEN_FLOOR_ID, cacheMs: 0, signal });
}
