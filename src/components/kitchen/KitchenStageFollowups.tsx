import { useCallback, useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import { Text } from "@/src/components/AppText";
import { Alert } from "@/src/components/ds";
import { kitchenProjectsApi, kitchenRequestKey, STAGE_LABELS, type KitchenProject, type KitchenStage, type KitchenStageFollowup } from "@/src/api/kitchenProjects";
import { spacing } from "@/src/theme/tokens";
import { kitchenRemindersApi, reminderScheduleLabel, useKitchenReminderRevision } from "@/src/api/kitchenReminders";
import { KitchenDateField } from "./KitchenFilters";
import { KitchenButton as Button, kitchenColors as colors, kitchenType as type } from "./KitchenPrimitives";
import { Choice, displayDate, KitchenPanel } from "./shared";
import { useKitchenDraft, useKitchenProject } from "./KitchenProjectState";
import { emptyReminderDraft, KitchenReminderFields } from "./KitchenReminderForm";

function useFollowupHistory(id: string, stage: KitchenStage, enabled: boolean) {
  const [rows, setRows] = useState<KitchenStageFollowup[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const revision = useKitchenReminderRevision(enabled);
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async (nextPage = 1) => {
    if (!enabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true); setError("");
    try {
      const result = await kitchenProjectsApi.followups(id, stage, nextPage, controller.signal);
      if (controller.signal.aborted) return;
      setRows(previous => nextPage === 1 ? result.rows : [...previous, ...result.rows.filter(row => !previous.some(existing => existing.id === row.id))]);
      setTotal(result.total); setPage(nextPage);
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load follow-ups.");
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false); }
    }
  }, [enabled, id, stage]);
  useEffect(() => {
    if (enabled) void load();
    return () => { request.current?.abort(); request.current = null; };
  }, [load, enabled, retry, revision]);
  return { rows, total, loading, error, reload: () => setRetry(value => value + 1), more: () => load(page + 1) };
}

function FollowupRows({ rows }: { rows: KitchenStageFollowup[] }) {
  return <>{rows.map(row => <View key={row.id} testID={`kitchen-followup-record-${row.number}`} style={{ gap: spacing.xs, paddingVertical: spacing.sm, borderBottomWidth: 1, borderColor: colors.border }}>
    <Text style={type.bodyStrong}>{STAGE_LABELS[row.stage]} · Follow-Up {row.number}</Text>
    {row.next_action ? <Text style={type.bodyStrong}>{row.next_action}</Text> : null}
    <Text style={type.body}>Discussion {displayDate(row.date)} · {row.interaction_type}</Text>
    {row.notes ? <Text style={type.body}>{row.notes}</Text> : null}
    <Text style={type.captionStrong}>{row.completed_at ? "Completed · " : ""}{reminderScheduleLabel({
      due_at: row.due_at ?? null, date_only_due: row.date_only_due ?? false,
    })}{row.assigned_to_name ? ` · ${row.assigned_to_name}` : ""}</Text>
    <Text style={type.caption}>{row.actor_name} · Recorded {displayDate(row.created_at)}</Text>
  </View>)}</>;
}

const newEntry = () => ({ ...emptyReminderDraft, discussion_date: "", interaction_type: "Visit" as "Visit" | "Call", idempotency_key: kitchenRequestKey() });

export function KitchenStageFollowups({ project, stage, disabled = false }: { project: KitchenProject; stage: KitchenStage; disabled?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [entryOpen, setEntryOpen] = useState(false);
  const [initial, setInitial] = useState(newEntry);
  const draftKey = `followup.${stage}.entry`;
  const [draft, setDraft] = useKitchenDraft(draftKey, initial);
  const { resetDraftValue, beginAuxiliaryWrite } = useKitchenProject();
  const history = useFollowupHistory(project.id, stage, expanded);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const permissions = project.permissions;
  const canEditStage = (value: KitchenStage) => value === "order" ? permissions?.can_update_order
    : value === "production" ? permissions?.can_update_production : permissions?.editable_stages?.includes(value);
  const canSave = !disabled && permissions?.can_update === true && canEditStage(stage) !== false && canEditStage(project.stage) !== false;
  const ready = canSave && Boolean(draft.next_action.trim() && draft.assigned_to);
  const changeDraft = (patch: Partial<typeof draft>) => {
    if (!pending.current && canSave) setDraft(value => ({ ...value, ...patch }));
  };
  const save = async () => {
    if (pending.current || !ready) return;
    const finishWrite = beginAuxiliaryWrite();
    if (!finishWrite) return;
    pending.current = true; setSaving(true); setError(""); setSaved("");
    try {
      const result = await kitchenRemindersApi.create(project.id, { ...draft, stage,
        discussion_date: draft.discussion_date || undefined, due_date: draft.due_date || null, due_time: draft.due_time || null });
      if (!mounted.current) return;
      resetDraftValue(draftKey);
      setInitial(newEntry());
      setEntryOpen(false); setSaved(`Follow-Up ${result.number} saved.`);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : "Could not save follow-up. Retry this entry.");
    } finally { finishWrite(); pending.current = false; if (mounted.current) setSaving(false); }
  };
  return <KitchenPanel>
    <Pressable accessibilityRole="button" accessibilityLabel="Follow-Up" accessibilityState={{ expanded }} aria-expanded={expanded} testID="kitchen-followup-toggle" onPress={() => setExpanded(value => !value)} style={{ minHeight: 44, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: spacing.sm }}>
      <Text style={type.titleSm}>Follow-Up</Text><Feather accessible={false} name={expanded ? "chevron-up" : "chevron-down"} size={20} color={colors.onSurfaceSecondary} />
    </Pressable>
    {expanded ? <View testID="kitchen-followup-content" style={{ gap: spacing.md }}>
      {history.loading ? <Text style={type.caption}>Loading follow-ups…</Text> : null}
      {history.error ? <Alert tone="error" title="Follow-ups unavailable" description={history.error} action={<Button label="Retry follow-ups" onPress={history.reload} />} /> : null}
      <FollowupRows rows={history.rows} />
      {!history.rows.length && !history.loading && !history.error ? <Text style={type.bodyMuted}>No follow-ups recorded.</Text> : null}
      {history.rows.length < history.total ? <Button label="Show earlier follow-ups" variant="secondary" loading={history.loading} onPress={history.more} /> : null}
      {saved ? <Text accessibilityLiveRegion="polite" style={type.caption}>{saved}</Text> : null}
      {entryOpen ? <View style={{ gap: spacing.md }} testID="kitchen-followup-form">
        <Text style={type.bodyStrong}>Follow-Up {(history.rows[0]?.number || 0) + 1}</Text>
        <KitchenDateField label="Discussion date (optional)" value={draft.discussion_date}
          onChange={discussion_date => changeDraft({ discussion_date })} disabled={!canSave || saving}
          defaultToToday={false} testID="kitchen-followup-date" />
        <Choice label="Interaction type" value={draft.interaction_type} values={["Visit", "Call"] as const}
          onChange={interaction_type => changeDraft({ interaction_type })} disabled={!canSave || saving} testID="kitchen-followup-type" />
        <KitchenReminderFields projectId={project.id} stage={stage} draft={draft} onChange={changeDraft} disabled={!canSave || saving} />
        {error ? <Alert tone="error" title="Follow-up not confirmed" description={error} /> : null}
        <Button label="Save follow-up" loading={saving} disabled={!ready} onPress={save} testID="kitchen-reminder-save" />
      </View> : canSave ? <Button label="Add Follow-Up" icon="plus" variant="secondary" disabled={history.loading || Boolean(history.error)} onPress={() => { setEntryOpen(true); setSaved(""); }} testID="kitchen-followup-add" /> : null}
    </View> : null}
  </KitchenPanel>;
}
