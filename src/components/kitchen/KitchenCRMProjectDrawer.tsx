import { useEffect, useId, useState } from "react";
import { Pressable, View } from "react-native";
import { usePathname } from "expo-router";
import Feather from "@expo/vector-icons/Feather";
import { Text } from "@/src/components/AppText";
import { ErrorState, LoadingState } from "@/src/components/ds";
import { ReferrerField, type ReferrerValue } from "@/src/components/customer/ReferrerField";
import { Overlay } from "@/src/design/Overlay";
import { NavigationLink } from "@/src/design/NavigationLink";
import { useBp } from "@/src/design/responsive";
import { useCustomerMergeAccess } from "@/src/hooks/use-customer-delete-access";
import { useActionAccess } from "@/src/hooks/use-permissions";
import { KITCHEN_FLOOR_ID } from "@/src/constants/floors";
import { kitchenCRMOverviewApi, useKitchenCRMRevision, type KitchenCRMDetails, type KitchenCRMProject } from "@/src/api/kitchenCRMOverview";
import { kitchenDisplayStage, kitchenProjectsApi, KITCHEN_VISIBLE_STAGES, STAGE_LABELS, type KitchenStage } from "@/src/api/kitchenProjects";
import { kitchenRemindersApi, useKitchenReminderRevision, type KitchenReminder } from "@/src/api/kitchenReminders";
import { formatPhone } from "@/src/utils/phone";
import { KitchenInterestSelect } from "./KitchenInterestSelect";
import { KitchenButton as Button, KitchenTextField, kitchenColors as colors, kitchenType as type } from "./KitchenPrimitives";
import { Choice, displayDate, ErrorNotice, KitchenPanel, useKitchenSubmission } from "./shared";
import { KitchenDateField } from "./KitchenFilters";
import { KitchenCRMTimeline, kitchenActivityTime } from "./KitchenCRMProjectHistory";
import { KitchenPostponeForm, KitchenReminderForm } from "./KitchenReminderForm";

const stageText = (stage: KitchenStage) => stage === "cad" ? "Plans" : stage === "order" ? "Production" : STAGE_LABELS[stage];
const detailLabels: Record<keyof KitchenCRMDetails, string> = {
  project_site: "Project / site", city: "City", lead_date: "Lead date", first_showroom_visit: "First showroom visit",
  source: "Source", interior: "Architect / interior", budget: "Budget", kitchen_preference: "Kitchen preference",
  site_address: "Site address", enquiry_notes: "Enquiry details and notes", original_lead_status: "Original lead status", stage_basis: "Stage basis",
};
const editFields = ["project_site", "city", "source", "budget", "site_address"] as const;
const leadFields = ["project_site", "source"] as const;

export function KitchenCRMProjectDrawer({ projectId, onClose, returnTo }: { projectId: string | null; onClose: () => void; returnTo?: string }) {
  return projectId ? <ProjectDrawer key={projectId} id={projectId} onClose={onClose} returnTo={returnTo} /> : null;
}

function ProjectDrawer({ id, onClose, returnTo }: { id: string; onClose: () => void; returnTo?: string }) {
  const { isPhone, isTablet, isDesktop } = useBp();
  const mergeGranted = useCustomerMergeAccess();
  const canViewCustomers = useActionAccess("customers", "view", true);
  const canManageCustomer = mergeGranted && canViewCustomers;
  const detailsId = useId();
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const showDetails = isDesktop || detailsExpanded;
  const pathname = usePathname();
  const [project, setProject] = useState<KitchenCRMProject | null>(null);
  const [next, setNext] = useState<KitchenReminder | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nextError, setNextError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [mode, setMode] = useState<"view" | "details" | "followup" | "reschedule">("view");
  const [confirmation, setConfirmation] = useState<KitchenStage | null>(null);
  const revision = useKitchenCRMRevision();
  const reminderRevision = useKitchenReminderRevision();
  const submission = useKitchenSubmission();
  const refresh = () => setRetry(value => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void kitchenCRMOverviewApi.project(id, controller.signal)
      .then(value => { if (!controller.signal.aborted) setProject(value); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [id, retry, revision, reminderRevision]);

  useEffect(() => {
    const controller = new AbortController();
    setNextError(null);
    void kitchenRemindersApi.next(id, controller.signal)
      .then(value => { if (!controller.signal.aborted) setNext(value); })
      .catch(cause => { if (!controller.signal.aborted) setNextError(cause.message); });
    return () => controller.abort();
  }, [id, retry, reminderRevision]);

  const stage = project && kitchenDisplayStage(project.stage);
  const moveStage = () => {
    if (!project || !confirmation) return;
    const payload = { target_stage: confirmation };
    void submission.submit([project.version, payload], key => kitchenProjectsApi.command(id, project.version, key, "crm_move_stage", payload), saved => {
      setConfirmation(null);
      if (saved.access_handoff) onClose();
      else refresh();
    });
  };
  const projectActions = stage && project ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12 }}>
    <NavigationLink href={`/kitchen/${encodeURIComponent(id)}/stages/${stage}?details=1&returnTo=${encodeURIComponent(returnTo || pathname)}` as any}
      onPress={onClose} testID="kitchen-crm-full-project" style={{ flexDirection: "row", gap: 8, alignItems: "center", minHeight: 44 }}>
      <Text style={[type.bodyStrong, { color: colors.brand }]}>View full project</Text><Feather name="arrow-right" size={16} color={colors.brand} />
    </NavigationLink>
    {canManageCustomer && project.customer.id ? <NavigationLink href={`/customers/${encodeURIComponent(project.customer.id)}` as any}
      onPress={onClose} testID="kitchen-crm-manage-customer" style={{ justifyContent: "center", minHeight: 44 }}>
      <Text style={[type.captionStrong, { color: colors.brand }]}>Manage customer</Text>
    </NavigationLink> : null}
  </View> : null;
  return <Overlay open onClose={onClose} title="Project details"
    subtitle={project ? [project.project_type, stage && STAGE_LABELS[stage]].filter(Boolean).join(" · ") : undefined}
    presentation={isPhone ? "fullscreen" : "drawer"} width={isTablet ? 500 : 570}
    dismissable={mode === "view" && !submission.busy} dismissOnBackdrop={false} testID="kitchen-crm-project-drawer">
    {error ? <ErrorState title="Project unavailable" subtitle={error} onRetry={refresh} /> : !project ? <LoadingState label="Loading project…" /> : <>
      <View style={{ flexDirection: "row", gap: 12, alignItems: "center" }}>
        <View accessible={false} style={{ backgroundColor: colors.brandTintStrong, borderRadius: 22, width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
          <Text style={[type.label, { color: colors.brand }]}>{project.customer.name.trim().split(/\s+/).slice(0, 2).map(part => part[0] || "").join("").toUpperCase()}</Text>
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={type.titleSm}>{project.customer.name}</Text>
          <Text style={type.caption}>{[formatPhone(project.customer.phone), project.reference].filter(Boolean).join(" · ")}</Text>
        </View>
      </View>
      {mode === "details" ? <EditDetails project={project} onCancel={() => setMode("view")} onSaved={() => { setMode("view"); refresh(); }} />
        : mode === "followup" ? <KitchenReminderForm projectId={id} onCancel={() => setMode("view")} onSaved={() => { setMode("view"); refresh(); }} />
        : mode === "reschedule" && next ? <KitchenPostponeForm reminder={next} onCancel={() => setMode("view")} onSaved={() => { setMode("view"); refresh(); }} />
        : <>
          {!isDesktop ? projectActions : null}
          <View role="group" accessibilityLabel="Project stage" style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {KITCHEN_VISIBLE_STAGES.map(item => <View key={item} style={{ flexBasis: "22%", flexGrow: 1, minWidth: 66 }}>
              <Pressable accessibilityRole="button" accessibilityLabel={item === "cad" ? "Plans (CAD File)" : stageText(item)}
                accessibilityState={{ selected: item === stage, disabled: !project.permissions.can_update || submission.busy || item === stage }}
                disabled={!project.permissions.can_update || submission.busy || item === stage} testID={`kitchen-crm-stage-${item}`}
                onPress={() => { submission.clearFeedback(); setConfirmation(item); }}
                style={({ pressed, hovered }) => ({ minHeight: 44, paddingHorizontal: 5, paddingVertical: 8, alignItems: "center", justifyContent: "center", borderRadius: 6, borderWidth: 1, borderColor: item === stage || item === confirmation ? colors.brand : colors.border, backgroundColor: item === stage || pressed || hovered ? colors.brandTint : colors.surfaceSecondary })}>
                <Text style={[type.captionStrong, { textAlign: "center", color: item === stage ? colors.brand : colors.onSurfaceSecondary }]}>{stageText(item)}</Text>
              </Pressable>
            </View>)}
          </View>
          {confirmation ? <View style={{ gap: 8 }}>
            <Text style={type.bodySm}>Move this project to {stageText(confirmation)}?</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Button label="Cancel" variant="secondary" disabled={submission.busy} onPress={() => { submission.clearFeedback(); setConfirmation(null); }} />
              <Button label="Move project" loading={submission.busy} onPress={moveStage} />
            </View>
            <ErrorNotice error={submission.error} stale={submission.stale} onReload={refresh} />
          </View> : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <View style={{ flexGrow: 1, flexBasis: 135, minWidth: 0 }}><KitchenPanel>
              <Text style={type.label}>Interest level</Text>
              <KitchenInterestSelect projectId={id} value={project.interest_status} version={project.version}
                editable={project.permissions.can_update && !submission.busy} onSaved={refresh} />
            </KitchenPanel></View>
            <View style={{ flexGrow: 1, flexBasis: 135, minWidth: 0 }}><KitchenPanel>
              <Text style={type.label}>Showroom visits</Text>
              <Text style={type.bodyStrong}>{project.showroom_visits} {project.showroom_visits === 1 ? "visit" : "visits"} recorded</Text>
            </KitchenPanel></View>
          </View>
          <View style={{ backgroundColor: colors.brandTint, borderRadius: 8, padding: 14, gap: 8 }}>
            <Text style={type.titleSm} accessibilityRole="header" aria-level={3}>Next step</Text>
            {nextError ? <Text accessibilityRole="alert" style={type.caption}>{nextError}</Text> : next ? <>
              <Text style={type.bodyStrong}>{next.next_action || "Follow-up"}</Text>
              <Text style={[type.caption, next.category === "overdue" ? { color: "#991B1B" } : null]}>
                {next.due_at ? kitchenActivityTime(next.due_at, next.date_only_due) : "No date set"}
                {next.category === "overdue" ? " · Overdue" : next.category === "today" ? " · Due today" : ""}
              </Text>
            </> : <Text style={type.bodySm}>No pending follow-up.</Text>}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {project.permissions.can_update ? <Button label="Add follow-up" icon="plus" onPress={() => setMode("followup")} testID="kitchen-crm-add-follow-up" /> : null}
              {next?.can_update ? <Button label="Reschedule" variant="outline" onPress={() => setMode("reschedule")} /> : null}
            </View>
          </View>
          <KitchenPanel>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              {isDesktop ? <Text style={type.titleSm} accessibilityRole="header" aria-level={3}>More details</Text> :
                <Pressable accessibilityRole="button" accessibilityLabel="More details" accessibilityState={{ expanded: showDetails }} aria-expanded={showDetails} aria-controls={detailsId}
                  onPress={() => setDetailsExpanded(value => !value)} testID="kitchen-crm-more-details"
                  style={{ minHeight: 44, flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text style={[type.titleSm, { flex: 1 }]}>More details</Text>
                  <Feather accessible={false} name={showDetails ? "chevron-up" : "chevron-down"} size={18} color={colors.onSurfaceMuted} />
                </Pressable>}
              {showDetails && (project.permissions.can_edit_details ?? project.permissions.can_update) ? <Button label="Edit details" variant="outline" size="sm" onPress={() => setMode("details")} testID="kitchen-crm-edit-details" /> : null}
            </View>
            {showDetails ? <View nativeID={detailsId} style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
              {(Object.keys(detailLabels) as (keyof KitchenCRMDetails)[]).filter(key => key !== "enquiry_notes" || project.details.enquiry_notes).map(key => <View key={key} style={{ flexBasis: key === "stage_basis" || key === "enquiry_notes" ? "100%" : "44%", flexGrow: 1, minWidth: 0, gap: 2 }}>
                <Text style={type.caption}>{detailLabels[key]}</Text>
                <Text style={type.bodySm}>{key === "lead_date" || key === "first_showroom_visit" ? displayDate(project.details[key]) : project.details[key] || "—"}</Text>
              </View>)}
            </View> : null}
          </KitchenPanel>
          <KitchenCRMTimeline entries={project.history} />
          {isDesktop ? projectActions : null}
        </>}
    </>}
  </Overlay>;
}

function EditDetails({ project, onCancel, onSaved }: { project: KitchenCRMProject; onCancel: () => void; onSaved: () => void }) {
  const [initial] = useState(project.details);
  const [draft, setDraft] = useState(initial);
  const [referrer, setReferrer] = useState<ReferrerValue>(project.referrer_id && project.referrer_type ? {
    id: project.referrer_id, type: project.referrer_type, name: project.referrer_name || project.details.interior || "", company: project.referrer_company,
  } : null);
  const [referrerChanged, setReferrerChanged] = useState(false);
  const [version] = useState(project.version);
  const submission = useKitchenSubmission();
  const change = (key: keyof KitchenCRMDetails, value: string) => setDraft(current => ({ ...current, [key]: value || null }));
  const save = () => {
    const fields = [...editFields, "lead_date", "kitchen_preference"] as const;
    const payload = Object.fromEntries(fields.filter(key => draft[key] !== initial[key]).map(key => [key, draft[key]]));
    if (referrerChanged) payload.referrer_id = referrer?.id || null;
    if (!Object.keys(payload).length) { onCancel(); return; }
    void submission.submit([version, payload], key => kitchenProjectsApi.command(project.id, version, key, "crm_edit_details", payload), onSaved);
  };
  return <View style={{ gap: 12 }}>
    <Text style={type.titleSm} accessibilityRole="header" aria-level={3}>Edit details</Text>
    {editFields.filter(key => key === "budget" ? project.permissions.can_edit_budget : !leadFields.some(field => field === key) || project.permissions.can_edit_lead).map(key => <KitchenTextField key={key} label={detailLabels[key]} value={draft[key] || ""} editable={!submission.busy} onChangeText={value => change(key, value)} multiline={key === "site_address"} />)}
    {project.permissions.can_edit_lead ? <>
    <KitchenDateField defaultToToday={false} label={detailLabels.lead_date} value={draft.lead_date || ""} disabled={submission.busy} onChange={value => change("lead_date", value)} />
    <Choice label={detailLabels.kitchen_preference} value={draft.kitchen_preference || ""} disabled={submission.busy}
      values={["New kitchen", "Renovation", "Other"]} onChange={value => change("kitchen_preference", value)} />
    <ReferrerField label={detailLabels.interior} floorId={KITCHEN_FLOOR_ID} value={referrer} disabled={submission.busy} allowCreate={false}
      onChange={value => { setReferrer(value); setReferrerChanged(true); }} />
    </> : null}
    <ErrorNotice error={submission.error} stale={submission.stale} />
    {submission.stale ? <Text style={type.caption}>Copy any edits you need to keep, then reopen the form to load the latest details.</Text> : null}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <Button label="Cancel" variant="secondary" disabled={submission.busy} onPress={onCancel} />
      <Button label="Save details" loading={submission.busy} onPress={save} />
    </View>
  </View>;
}
