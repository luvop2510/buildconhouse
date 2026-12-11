import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";
import { api, subscribeApiCacheInvalidation } from "@/src/api/client";
import type { KitchenPage, KitchenStage } from "@/src/api/kitchenProjects";
import { KITCHEN_FLOOR_ID } from "@/src/constants/floors";

export const KITCHEN_REMINDER_TABS = {
  today: "Today",
  overdue: "Overdue",
  upcoming: "Upcoming",
  no_date: "No date set",
  completed: "Completed",
  all: "All",
} as const;

export type KitchenReminderTab = keyof typeof KITCHEN_REMINDER_TABS;
export type KitchenReminderCounts = Record<KitchenReminderTab, number>;
export type KitchenReminder = {
  id: string;
  project_id: string;
  customer_name: string | null;
  customer_phone: string | null;
  stage: KitchenStage;
  interest: string | null;
  version: number;
  next_action: string | null;
  notes: string | null;
  due_at: string | null;
  date_only_due: boolean;
  category: Exclude<KitchenReminderTab, "all">;
  can_update: boolean;
  assigned_to: string | null;
  assigned_to_name: string | null;
  created_at: string;
  completed_at: string | null;
};
export type KitchenReminderEvent = {
  id: string;
  project_id: string;
  customer_name: string | null;
  title: string;
  at: string;
  note?: string | null;
  actor_name?: string | null;
};
type Filters = { tab?: KitchenReminderTab; search?: string; assignee?: string; projectId?: string; page?: number; limit?: number };
type ReminderSchedule = { due_date: string | null; due_time: string | null };
export type CreateKitchenReminder = ReminderSchedule & {
  notes: string; next_action: string; assigned_to: string; completed?: boolean; idempotency_key: string;
  stage?: KitchenStage; discussion_date?: string; interaction_type?: "Visit" | "Call";
};
export type PostponeKitchenReminder = ReminderSchedule & { reason: string; expected_due_at: string | null; idempotency_key: string };
export type KitchenReminderMember = { id: string; name: string };
export type KitchenReminderSummary = {
  counts: KitchenReminderCounts;
  pending: number;
  attention: KitchenReminder[];
  recent: KitchenReminderEvent[];
};

const base = "/kitchen-projects/crm/reminders";
const options = { floorId: KITCHEN_FLOOR_ID, cacheMs: 0 };
const projectPath = (id: string) => `${base}/${encodeURIComponent(id)}`;
function query(values: Record<string, string | number | undefined>) {
  const params = new URLSearchParams();
  for (const [name, val] of Object.entries(values)) {
    if (val != null && val !== "") params.set(name, String(val));
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : "";
}

const listeners = new Set<() => void>();
let revision = 0;
let stopWatching: (() => void) | undefined;
export function invalidateKitchenReminders() {
  revision += 1;
  listeners.forEach(notify => notify());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!stopWatching) {
    const dayMs = 86_400_000;
    const istOffsetMs = 330 * 60_000;
    let timer: ReturnType<typeof setTimeout>;
    let mutationTimer: ReturnType<typeof setTimeout>;
    const unsubscribe = subscribeApiCacheInvalidation(() => {
      clearTimeout(mutationTimer);
      mutationTimer = setTimeout(invalidateKitchenReminders, 100);
    });
    const rollover = () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, dayMs - (Date.now() + istOffsetMs) % dayMs + 50);
    };
    function refresh() {
      invalidateKitchenReminders();
      rollover();
    }
    rollover();
    const onVisibility = () => { if (!document.hidden) refresh(); };
    const subscription = Platform.OS !== "web" ? AppState.addEventListener("change", state => {
      if (state === "active") refresh();
    }) : undefined;
    if (Platform.OS === "web" && typeof window !== "undefined") {
      window.addEventListener("focus", refresh);
      document.addEventListener("visibilitychange", onVisibility);
    }
    stopWatching = () => {
      clearTimeout(timer);
      clearTimeout(mutationTimer);
      unsubscribe();
      subscription?.remove();
      if (Platform.OS === "web" && typeof window !== "undefined") {
        window.removeEventListener("focus", refresh);
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { stopWatching?.(); stopWatching = undefined; }
  };
}

const noSubscription = () => () => {};
export const useKitchenReminderRevision = (enabled = true) => useSyncExternalStore(enabled ? subscribe : noSubscription, () => revision, () => 0);

async function mutation<T>(path: string, body: object) {
  const result = await api.patch<T>(path, body, options);
  invalidateKitchenReminders();
  return result;
}

export function reminderScheduleLabel(reminder: Pick<KitchenReminder, "due_at" | "date_only_due">) {
  if (!reminder.due_at) return "No date set";
  const due = new Date(reminder.due_at);
  if (!Number.isFinite(due.getTime())) return "No date set";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric",
    ...(!reminder.date_only_due && !/^\d{4}-\d{2}-\d{2}$/.test(reminder.due_at)
      ? { hour: "numeric", minute: "2-digit", timeZoneName: "short" } as const : {}),
  }).format(due);
}

export const kitchenRemindersApi = {
  list: ({ projectId, ...filters }: Filters, signal?: AbortSignal) => api.get<KitchenPage<KitchenReminder> & { counts: KitchenReminderCounts }>(
    `${base}${query({ ...filters, project_id: projectId })}`, { ...options, signal }),
  summary: (signal?: AbortSignal) => api.get<KitchenReminderSummary>(`${base}/summary`, { ...options, signal }),
  pendingCount: (signal?: AbortSignal) => api.get<{ pending: number }>(`${base}/pending`, { ...options, signal }),
  members: (projectId?: string, signal?: AbortSignal, stage?: KitchenStage) => api.get<{ rows: KitchenReminderMember[] }>(
    `${base}/members${query({ project_id: projectId, stage })}`, { ...options, signal }),
  next: (projectId: string, signal?: AbortSignal) => api.get<KitchenReminder | null>(`${projectPath(projectId)}/next`, { ...options, signal }),
  create: (projectId: string, body: CreateKitchenReminder) => mutation<{ number: number }>(projectPath(projectId), body),
  complete: (projectId: string, reminderId: string) => mutation<{ completed: true }>(`${projectPath(projectId)}/${encodeURIComponent(reminderId)}/complete`, {}),
  postpone: (projectId: string, reminderId: string, body: PostponeKitchenReminder) => mutation<{ rescheduled: true }>(
    `${projectPath(projectId)}/${encodeURIComponent(reminderId)}/postpone`, body),
};
