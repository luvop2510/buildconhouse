import { useEffect, useState, type ComponentProps } from "react";
import { useIsFocused } from "@react-navigation/native";
import { useRouter } from "expo-router";
import { Pressable, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import { Text } from "@/src/components/AppText";
import { ErrorState, LoadingState } from "@/src/components/ds";
import { NavigationLink } from "@/src/design/NavigationLink";
import { Overlay } from "@/src/design/Overlay";
import { useActionAccess, useModuleAccess } from "@/src/hooks/use-permissions";
import { kitchenCRMOverviewApi, useKitchenCRMRevision, type KitchenCRMOverview, type KitchenInterestCounts } from "@/src/api/kitchenCRMOverview";
import { STAGE_LABELS, kitchenProjectsApi, type KitchenProject } from "@/src/api/kitchenProjects";
import { kitchenRemindersApi, reminderScheduleLabel, useKitchenReminderRevision, type KitchenReminder } from "@/src/api/kitchenReminders";
import { KitchenFloor, KitchenPage, ErrorNotice, useKitchenSubmission } from "./shared";
import { KitchenCustomerSearch } from "./KitchenCustomerSearch";
import { KitchenButton as Button, kitchenColors as colors, kitchenType as type } from "./KitchenPrimitives";
import { KITCHEN_INTEREST_COLORS, KITCHEN_INTERESTS } from "./KitchenInterestSelect";
import { KitchenCRMProjectDrawer } from "./KitchenCRMProjectDrawer";
import { KitchenContactButtons } from "./KitchenContactButtons";
import { kitchenActivityTime } from "./KitchenCRMProjectHistory";

type Icon = ComponentProps<typeof Feather>["name"];
const card = { borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.surfaceSecondary, minWidth: 0 };
const titleStyle = { ...type.titleSm, fontSize: 16 };
const signals = { ...KITCHEN_INTEREST_COLORS, Unrated: { background: "#CDD8E7", text: "#64748B" } };
const interest = [...KITCHEN_INTERESTS, "Unrated"] as const;
const total = (values?: KitchenInterestCounts) => values ? interest.reduce((sum, key) => sum + (values[key] || 0), 0) : undefined;

type ReminderSummary = Awaited<ReturnType<typeof kitchenRemindersApi.summary>>;
type Recent = { id: string; project_id: string; customer_name: string | null; title: string; at?: string | null };

export function KitchenDashboard() {
  return <KitchenFloor><DashboardContent /></KitchenFloor>;
}

function DashboardContent() {
  const router = useRouter();
  const focused = useIsFocused();
  const canAccess = useModuleAccess();
  const canCreateLead = useActionAccess("kitchen_lead", "create");
  const canRecordVisit = useActionAccess("kitchen_visit", "update");
  const canCreateVisit = useActionAccess("kitchen_visit", "create");
  const [width, setWidth] = useState(0);
  const [overview, setOverview] = useState<KitchenCRMOverview | null>(null);
  const [summary, setSummary] = useState<ReminderSummary | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [reminderError, setReminderError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [visitPicker, setVisitPicker] = useState(false);
  const revision = useKitchenCRMRevision();
  const reminderRevision = useKitchenReminderRevision();
  const refresh = () => setRetry(value => value + 1);
  const leadAccess = canAccess("kitchen-lead") && (overview?.allowed_stages?.includes("lead") ?? true);
  const visitAccess = canAccess("kitchen-visit") && (overview?.allowed_stages?.includes("visit") ?? true);
  const wide = width >= 840;
  const kpiWidth = width ? (width - (wide ? 36 : 12)) / (wide ? 4 : 2) : "48%";

  useEffect(() => {
    if (!focused) return;
    const controller = new AbortController();
    setOverviewError(null);
    void kitchenCRMOverviewApi.overview(controller.signal)
      .then(value => { if (!controller.signal.aborted) setOverview(value); })
      .catch(error => { if (!controller.signal.aborted) setOverviewError(error.message); });
    return () => controller.abort();
  }, [focused, revision, retry]);

  useEffect(() => {
    if (!focused) return;
    const controller = new AbortController();
    setReminderError(null);
    void kitchenRemindersApi.summary(controller.signal)
      .then(value => { if (!controller.signal.aborted) setSummary(value); })
      .catch(error => { if (!controller.signal.aborted) setReminderError(error.message); });
    return () => controller.abort();
  }, [focused, reminderRevision, retry]);

  const recent = [...(overview?.recent || []), ...(summary?.recent || [])]
    .sort((first, second) => (second.at || "").localeCompare(first.at || ""))
    .filter((entry, index, entries) => entries.findIndex(item => item.id === entry.id) === index)
    .slice(0, 5);
  return <KitchenPage title="Kitchen overview" overline="KITCHEN WORKSPACE" subtitle="Every enquiry, every visit, every next step."
    customerSearch={false} contentStyle={{ gap: 16 }}
    right={<>
      {leadAccess && canCreateLead ? <Button label="Add lead" variant="outline" icon="plus" testID="kitchen-overview-add-lead" onPress={() => router.push("/kitchen/stages/lead?create=1" as any)} /> : null}
      {visitAccess && canCreateVisit ? <Button label="Add visit" icon="plus" testID="kitchen-overview-add-visit" onPress={() => router.push("/kitchen/stages/visit?create=1" as any)} /> : null}
      {visitAccess && canRecordVisit ? <Button label="Visit for existing project" variant="outline" testID="kitchen-overview-existing-visit" onPress={() => setVisitPicker(true)} /> : null}
    </>}>
    <View testID="kitchen-dashboard" onLayout={event => setWidth(Math.round(event.nativeEvent.layout.width))} style={{ minWidth: 0, gap: 14 }}>
      {!overview && !overviewError ? <LoadingState label="Loading Kitchen overview…" /> : null}
      {overviewError ? <ErrorState title="Kitchen overview unavailable" subtitle={overviewError} onRetry={refresh} /> : null}
      {reminderError ? <ErrorState title="Follow-up totals unavailable" subtitle={reminderError} onRetry={refresh} /> : null}
      {overview ? <View style={{ ...card, backgroundColor: "#EFF8F2", borderColor: "#CFE5D8", paddingHorizontal: 14, paddingVertical: 10, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }} testID="kitchen-import-summary">
        <Feather name="check-circle" color="#166534" size={18} accessible={false} />
        <Text style={[type.bodySm, { flex: 1, color: "#14532D", minWidth: 150 }]}>
          {overview.import_summary ? `${overview.import_summary.customers} customer records · ${overview.import_summary.interiors} architect / interior contacts · ${overview.import_summary.combined} repeat rows combined`
            : "No Kitchen spreadsheet import history is available."}
        </Text>
        {overview.stages_to_confirm != null ? <LinkLabel href="/kitchen/projects?stages_to_confirm=1" label={`${overview.stages_to_confirm} stages to confirm`} /> : null}
      </View> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
        {leadAccess ? <Kpi width={kpiWidth} title="Open leads" detail="Before a showroom visit" count={overviewError ? undefined : total(overview?.pipelines.lead)} icon="user-plus" ink="#1E40AF" tint="#DBEAFE" href="/kitchen/stages/lead" /> : null}
        {visitAccess ? <Kpi width={kpiWidth} title="Showroom visits" detail="Clients in the Visit stage" count={overviewError ? undefined : total(overview?.pipelines.visit)} icon="map-pin" ink="#166534" tint="#DCFCE7" href="/kitchen/stages/visit" /> : null}
        <Kpi width={kpiWidth} title="Due today" detail="Conversations to move forward" count={reminderError ? undefined : summary?.counts.today} icon="calendar" ink="#92400E" tint="#FEF3C7" href="/kitchen/follow-ups?tab=today" />
        <Kpi width={kpiWidth} title="Overdue" detail="Next steps that need attention" count={reminderError ? undefined : summary?.counts.overdue} icon="alert-circle" ink="#991B1B" tint="#FEE2E2" href="/kitchen/follow-ups?tab=overdue" />
      </View>
      {overview && !overviewError ? <View style={{ flexDirection: width >= 680 ? "row" : "column", gap: 12 }}>
        {leadAccess ? <Pipeline stage="lead" values={overview.pipelines.lead} /> : null}
        {visitAccess ? <Pipeline stage="visit" values={overview.pipelines.visit} /> : null}
      </View> : null}
      <View style={{ flexDirection: wide ? "row" : "column", gap: 12 }}>
        <View style={{ ...card, flex: 1.8, paddingHorizontal: 14, paddingVertical: 8, gap: 2 }} testID="kitchen-crm-needs-attention">
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
            <Text accessibilityRole="header" aria-level={2} style={titleStyle}>Needs your attention</Text>
            <LinkLabel href="/kitchen/follow-ups?tab=all" label="View all" />
          </View>
          {summary && !reminderError ? summary.attention.length
            ? summary.attention.map(entry => <AttentionRow key={entry.id} entry={entry} onPress={() => setProjectId(entry.project_id)} />)
            : <Text style={[type.caption, { paddingBottom: 14 }]}>No follow-ups are due today or overdue.</Text> : null}
        </View>
        <View style={{ ...card, flex: 1, paddingHorizontal: 14, paddingVertical: 12, gap: 8 }} testID="kitchen-crm-recent">
          <Text accessibilityRole="header" aria-level={2} style={titleStyle}>Recent conversations</Text>
          {recent.map(entry => <RecentRow key={entry.id} entry={entry} onPress={() => setProjectId(entry.project_id)} />)}
          {summary && overview && !recent.length ? <Text style={type.caption}>No recent activity.</Text> : null}
        </View>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
        <KitchenCustomerSearch onProject={project => setProjectId(project.id)} />
        <LinkLabel href="/kitchen/projects" label="View all customer projects" />
        <NavigationLink href="/kitchen/lost" testID="kitchen-dashboard-lost" style={{ minHeight: 44, justifyContent: "center" }}><Text style={[type.captionStrong, { color: colors.brand }]}>Lost Customers</Text></NavigationLink>
      </View>
    </View>
    <KitchenCRMProjectDrawer projectId={projectId} onClose={() => setProjectId(null)} />
    {visitPicker ? <VisitPicker allowLead={leadAccess} onClose={() => setVisitPicker(false)} /> : null}
  </KitchenPage>;
}

function Badge({ icon, tint, ink }: { icon: Icon; tint: string; ink: string }) {
  return <View accessible={false} style={{ width: 34, height: 34, borderRadius: 9, backgroundColor: tint, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
    <Feather accessible={false} name={icon} size={16} color={ink} />
  </View>;
}

function Kpi({ width, href, title, count, detail, icon, tint, ink }: {
  width: number | "48%"; href: string; title: string; detail: string; count?: number; icon: Icon; tint: string; ink: string;
}) {
  return <NavigationLink href={href as any} accessibilityLabel={`${title}, ${count ?? "count unavailable"}. ${detail}`}
    testID={`kitchen-kpi-${title.toLowerCase().replaceAll(" ", "-")}`}
    style={({ hovered, pressed }) => ({ ...card, width, padding: 13, minHeight: 118, borderColor: hovered || pressed ? colors.brand : colors.border, gap: 5 })}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 5 }}>
      <Text style={[type.captionStrong, { flexShrink: 1 }]}>{title}</Text><Badge icon={icon} tint={tint} ink={ink} />
    </View>
    <Text style={[type.titleLg, { fontVariant: ["tabular-nums"] }]}>{count ?? "—"}</Text>
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
      <Text style={[type.caption, { flex: 1 }]}>{detail}</Text><Feather name="arrow-right" size={15} color={colors.onSurfaceMuted} accessible={false} />
    </View>
  </NavigationLink>;
}

function Pipeline({ stage, values }: { stage: "lead" | "visit"; values?: KitchenInterestCounts }) {
  const isLead = stage === "lead";
  const count = total(values);
  const categories = interest.filter(key => key !== "Unrated" || Boolean(values?.Unrated));
  return <View style={{ ...card, flex: 1, padding: 14, gap: 12 }} testID={`kitchen-crm-pipeline-${stage}`}>
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 9 }}>
      <Badge icon={isLead ? "user-plus" : "map-pin"} tint={isLead ? "#DBEAFE" : "#DCFCE7"} ink={isLead ? "#1E40AF" : "#166534"} />
      <View style={{ flex: 1, minWidth: 100 }}>
        <Text style={type.overline}>{isLead ? "BEFORE THE SHOWROOM" : "AFTER THE CONVERSATION"}</Text>
        <Text accessibilityRole="header" aria-level={2} style={titleStyle}>{isLead ? "Leads" : "Showroom visits"}</Text>
      </View>
      <Text style={type.caption}><Text style={type.titleSm}>{count ?? "—"}</Text> projects</Text>
    </View>
    <View accessible={false} style={{ flexDirection: "row", gap: 2, height: 5, borderRadius: 3, backgroundColor: count ? "transparent" : signals.Unrated.background, overflow: "hidden" }}>
      {values && interest.map(key => values[key] ? <View key={key} style={{ flex: values[key], height: 5, borderRadius: 3, backgroundColor: signals[key].background }} /> : null)}
    </View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
      {categories.map(key => <View key={key} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
        <View accessible={false} style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: signals[key].text }} />
        <Text style={type.caption}>{key} <Text style={type.captionStrong}>{values?.[key] ?? "—"}</Text></Text>
      </View>)}
    </View>
    <View style={{ borderTopWidth: 1, borderColor: colors.divider, flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
      <Text style={[type.caption, { flexShrink: 1 }]}>{isLead ? "Enquiries awaiting the next conversation." : "Projects in the showroom Visit stage."}</Text>
      <LinkLabel href={`/kitchen/stages/${stage}`} label={isLead ? "View leads" : "View visits"} />
    </View>
  </View>;
}

function LinkLabel({ href, label }: { href: string; label: string }) {
  return <NavigationLink href={href as any} accessibilityLabel={label} style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6 }}>
    <Text style={[type.captionStrong, { color: colors.brand }]}>{label}</Text><Feather accessible={false} name="arrow-right" size={15} color={colors.brand} />
  </NavigationLink>;
}

function AttentionRow({ entry, onPress }: { entry: KitchenReminder; onPress: () => void }) {
  const [contactError, setContactError] = useState("");
  const overdue = entry.category === "overdue";
  const customer = entry.customer_name || "Customer";
  const initials = customer.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join("").toUpperCase();
  return <View testID={`kitchen-attention-${entry.id}`} style={{ borderTopWidth: 1, borderColor: colors.divider, paddingVertical: 8, gap: 7 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={`Open project details for ${customer}`} onPress={onPress}
      style={({ hovered, pressed }) => ({ minHeight: 48, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, borderRadius: 6, backgroundColor: hovered || pressed ? colors.brandTint : "transparent" })}>
      <View accessible={false} style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: "#EBE4F5", alignItems: "center", justifyContent: "center" }}>
        <Text style={[type.captionStrong, { color: "#513C73" }]}>{initials}</Text>
      </View>
      <View style={{ flex: 1, minWidth: 98 }}>
        <Text style={type.bodyStrong}>{entry.next_action || "Follow-up"}</Text>
        <Text style={type.caption}>{customer} · {STAGE_LABELS[entry.stage]} · Follow-up</Text>
      </View>
      <Text style={[type.captionStrong, { borderRadius: 6, paddingHorizontal: 7, paddingVertical: 3, backgroundColor: overdue ? "#FEE2E2" : "#FEF3C7", color: overdue ? "#991B1B" : "#92400E" }]}>
        {reminderScheduleLabel(entry)} · {overdue ? "Overdue" : "Due today"}
      </Text>
      <Feather name="chevron-right" accessible={false} size={16} color={colors.onSurfaceMuted} />
    </Pressable>
    <View style={{ paddingStart: 40, gap: 6 }}>
      {entry.notes ? <Text style={type.bodySm}>{entry.notes}</Text> : null}
      <KitchenContactButtons phone={entry.customer_phone} onError={setContactError} />
      {contactError ? <Text accessibilityRole="alert" style={type.caption}>{contactError}</Text> : null}
    </View>
  </View>;
}

function RecentRow({ entry, onPress }: { entry: Recent; onPress: () => void }) {
  return <Pressable accessibilityRole="button" onPress={onPress} style={({ hovered, pressed }) => ({ flexDirection: "row", alignItems: "flex-start", gap: 8, paddingVertical: 3, minHeight: 52, borderRadius: 6, backgroundColor: hovered || pressed ? colors.brandTint : "transparent" })}>
    <Badge icon="message-square" tint={colors.brandTint} ink={colors.brand} />
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text style={[type.captionStrong, { color: colors.brand }]}>{entry.customer_name || "Customer"}</Text>
      <Text style={type.bodySm}>{entry.title}</Text>
      {entry.at ? <Text style={type.caption}>{kitchenActivityTime(entry.at, true)}</Text> : null}
    </View>
  </Pressable>;
}

function VisitPicker({ allowLead, onClose }: { allowLead: boolean; onClose: () => void }) {
  const router = useRouter();
  const [stage, setStage] = useState<"visit" | "lead">("visit");
  const [selected, setSelected] = useState<KitchenProject | null>(null);
  const submission = useKitchenSubmission();
  const openVisit = (id: string) => {
    onClose();
    router.push(`/kitchen/${encodeURIComponent(id)}/stages/visit?returnTo=%2Fkitchen` as any);
  };
  return <Overlay open onClose={onClose} title="Visit for existing project" subtitle="Choose a Kitchen project to open its showroom visit form."
    dismissable={!submission.busy} testID="kitchen-add-visit">
    {allowLead && !selected ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <Button label="Showroom visits" variant={stage === "visit" ? "brandLight" : "secondary"} onPress={() => setStage("visit")} />
      <Button label="Open leads" variant={stage === "lead" ? "brandLight" : "secondary"} onPress={() => setStage("lead")} />
    </View> : null}
    {!selected ? <KitchenCustomerSearch key={stage} inline stage={stage} onProject={project => {
      if (stage === "visit") openVisit(project.id);
      else setSelected(project);
    }} /> : <>
      <Text style={type.body}>Move {selected.customer.name} to Visit and open the showroom visit form?</Text>
      <ErrorNotice error={submission.error} stale={submission.stale} onReload={() => { setSelected(null); submission.clearFeedback(); }} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button label="Back to projects" variant="secondary" disabled={submission.busy} onPress={() => { setSelected(null); submission.clearFeedback(); }} />
        <Button label="Open visit form" loading={submission.busy} onPress={() => void submission.submit(
          [selected.id, selected.version], key => kitchenProjectsApi.command(selected.id, selected.version, key, "crm_move_stage", { target_stage: "visit" }),
          saved => saved.access_handoff ? onClose() : openVisit(saved.id),
        )} />
      </View>
    </>}
  </Overlay>;
}
