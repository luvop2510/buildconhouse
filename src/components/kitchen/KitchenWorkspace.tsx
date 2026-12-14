import { hasGrantAccess } from "@/src/team-delegation";
import { formatPhone } from "@/src/utils/phone";
import { useCallback, useEffect, useRef, useState } from "react";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { Alert as NativeAlert, Platform, View } from "react-native";
import { Text } from "@/src/components/AppText";
import { Alert, EmptyState, ErrorState, LoadingState, SearchField, Sheet } from "@/src/components/ds";
import { useBp } from "@/src/design/responsive";
import { useKitchenCRMRevision } from "@/src/api/kitchenCRMOverview";
import { useActionAccess } from "@/src/hooks/use-permissions";
import { NavigationLink } from "@/src/design/NavigationLink";
import { KITCHEN_STAGES, KITCHEN_VISIBLE_STAGES, kitchenDisplayStage, STAGE_LABELS, kitchenProjectsApi, type KitchenAssignee, type KitchenCustomer, type KitchenInterest, type KitchenLead, type KitchenVisit, type KitchenPage, type KitchenProject, type KitchenStage, type KitchenPolicy } from "@/src/api/kitchenProjects";
import { ErrorNotice, errorText, KitchenFloor, KitchenPage as KitchenPageFrame, KitchenPanel, useKitchenSubmission, Choice } from "./shared";
import { AssigneeChoice } from "./KitchenAssignment";
import { LeadFields } from "./KitchenLeadFields";
import { spacing } from "@/src/theme/tokens";
import { KitchenButton as Button, KitchenFieldRow, KitchenTextField as TextField, kitchenColors as colors, kitchenType as type } from "./KitchenPrimitives";
import { useAuth } from "@/src/state/auth";
import { KitchenDateField, KitchenOption } from "./KitchenFilters";
import { kitchenToday } from "./KitchenDates";
import { referrerLabel } from "@/src/utils/referrer";
import { useKitchenExitGuard } from "./KitchenExitGuard";
import { KitchenPolicyEditor } from "./KitchenPolicy";
import { downloadApiFile } from "@/src/utils/downloadFile";
import { KITCHEN_FLOOR_ID } from "@/src/constants/floors";
import { KitchenWorkbookExport } from "./KitchenWorkbookExport";
import { useKitchenLeadSubmission } from "./KitchenLeadSubmission";
import type { KitchenIntakeStage } from "./KitchenLeadRecovery";
import { CustomerIdentityChoice } from "@/src/components/customer/CustomerIdentityChoice";
import { listKitchenCRMProjects, type KitchenCRMProjectFilters, type KitchenCRMProjectPage, type KitchenCRMProjectRow } from "@/src/api/kitchenCRMProjects";
import { NavigationTabs } from "@/src/design/NavigationTabs";
import { defaultCRMTableValues, KitchenCRMTable, KitchenCRMTableFilters, kitchenFollowupTabs, type KitchenCRMTableValues } from "./KitchenCRMTable";
import { KitchenCRMProjectDrawer } from "./KitchenCRMProjectDrawer";
import { KitchenRestoreProject } from "./KitchenRestoreProject";
import { KITCHEN_INTERESTS } from "./KitchenInterestSelect";
export { LeadFields } from "./KitchenLeadFields";

const LIMIT = 25;
export type KitchenWorkspacePage = "overview" | "projects" | "workflow" | "stage" | "completed" | "lost" | "review" | "settings" | "new";
type WorkspaceProps = { page?: KitchenWorkspacePage; stage?: KitchenStage };
const stageDescriptions: Record<KitchenStage, string> = { lead: "Record the enquiry, then convert it to a showroom visit.", visit: "Record the showroom visit and preferred display model.", cad: "Record CAD receipt and prepare the design for presentation.", design: "Present the design, record revisions and obtain customer approval.", quotation: "Receive the company quotation and record the customer's response.", order: "Record the order, installments and production progress.", production: "Record when production starts and finishes.", installation: "Record installation progress and actual site visits.", completed: "Finished installations, with their complete project history." };
const one = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] || "" : value || "";
const url = (path: string, values: Record<string, string | number | undefined>) => { const query = Object.entries(values).filter(([, value]) => value !== "" && value !== undefined).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`).join("&"); return `${path}${query ? `?${query}` : ""}`; };
export function KitchenWorkspace(props: WorkspaceProps) { return <KitchenFloor><Workspace {...props} /></KitchenFloor>; }

function Workspace({ stage = "lead", page: requestedPage }: WorkspaceProps) {
  const router = useRouter();
  const { isPhone, isTablet } = useBp();
  const params = useLocalSearchParams<Record<string, string | string[]>>();
  const { staff } = useAuth();
  const visitIntake = stage === "visit";
  const intakeStage = visitIntake ? "visit" : "lead";
  const createAccess = useActionAccess(`kitchen_${intakeStage}`, "create", true);
  const stageExport = useActionAccess(`kitchen_${stage}`, "export", true);
  const canExport = (requestedPage === "projects" || requestedPage === "lost") && staff?.custom_access
    ? KITCHEN_STAGES.filter(value => hasGrantAccess(staff.access_grants, KITCHEN_FLOOR_ID, `kitchen_${value}`)).every(value => hasGrantAccess(staff.access_grants, KITCHEN_FLOOR_ID, `kitchen_${value}`, "export"))
    : stageExport;
  const [policy, setPolicy] = useState<KitchenPolicy | null>(null);
  const [intakeNotice, setIntakeNotice] = useState<string | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [workers, setWorkers] = useState<KitchenAssignee[]>([]);
  const [workerError, setWorkerError] = useState(false);
  const [workersLoading, setWorkersLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const owner = staff?.role === "owner";
  const page = requestedPage === "lost" ? "lost" : requestedPage === "projects" ? "projects" : stage === "completed" ? "completed" : "stage";
  const canCreate = page === "stage" && (stage === "lead" || visitIntake) && createAccess;
  const path = page === "lost" ? "/kitchen/lost" : page === "projects" ? "/kitchen/projects" : `/kitchen/stages/${stage}`;
  const values = Object.fromEntries(Object.entries(defaultCRMTableValues).map(([name, fallback]) => [name, one(params[name]) || fallback])) as KitchenCRMTableValues;
  const reviewPending = stage === "lead" && one(params.duplicate_review) === "pending";
  const returnTo = url(path, reviewPending ? { ...values, duplicate_review: "pending" } : values);
  const [createOpen, setCreateOpen] = useState(one(params.create) === "1");
  const [settingsOpen, setSettingsOpen] = useState(one(params.settings) === "1");
  useEffect(() => { setCreateOpen(one(params.create) === "1"); }, [params.create]);
  useEffect(() => { setSettingsOpen(one(params.settings) === "1"); }, [params.settings]);
  const setValues = useCallback((patch: Partial<KitchenCRMTableValues>) => router.setParams(patch), [router]);
  const [search, setSearch] = useState(values.search);
  useEffect(() => { setSearch(values.search); }, [values.search]);
  useEffect(() => { if (search === values.search) return; const timer = setTimeout(() => router.setParams({ search, page: "1" }), 250); return () => clearTimeout(timer); }, [search, values.search, router]);
  useEffect(() => {
    if (!(createOpen && createAccess) && !(settingsOpen && owner)) return;
    const controller = new AbortController();
    kitchenProjectsApi.configuration(controller.signal).then(value => { if (!controller.signal.aborted) { setPolicy(value); setPolicyError(null); } }).catch(error => { if (!controller.signal.aborted) setPolicyError(errorText(error)); });
    return () => controller.abort();
  }, [createOpen, createAccess, settingsOpen, owner, retry]);
  useEffect(() => {
    if (!settingsOpen || !owner) return;
    const controller = new AbortController();
    setWorkersLoading(true);
    kitchenProjectsApi.assignees(controller.signal).then(value => { if (!controller.signal.aborted) { setWorkers(value.rows); setWorkerError(false); } }).catch(() => { if (!controller.signal.aborted) setWorkerError(true); }).finally(() => { if (!controller.signal.aborted) setWorkersLoading(false); });
    return () => controller.abort();
  }, [settingsOpen, owner, retry]);
  const requestCreateClose = useRef<(() => void) | null>(null);
  const closeCreate = (reference?: string) => {
    requestCreateClose.current = null;
    setCreateOpen(false);
    if (reference) setSearch(reference);
    router.setParams({ ...(reference ? { ...defaultCRMTableValues, search: reference } : {}), create: "" });
  };
  const closeSettings = () => { setSettingsOpen(false); router.setParams({ settings: "" }); };
  return <KitchenPageFrame title={page === "lost" ? "Lost Customers" : page === "projects" ? "Customer projects" : STAGE_LABELS[stage]} subtitle={page === "lost" ? "Customers marked lost across Kitchen stages." : page === "projects" ? "View customer projects across all eight stages." : stageDescriptions[stage]} overline={page === "lost" || page === "projects" ? "Kitchen · All stages" : `Kitchen · Stage ${KITCHEN_VISIBLE_STAGES.indexOf(kitchenDisplayStage(stage)) + 1} of 8`}
    right={<View style={{ flexDirection: "row", flexWrap: "wrap", minWidth: 0, maxWidth: "100%", flexShrink: 1, gap: spacing.sm }}>{owner ? <Button label="Department settings" icon="settings" variant="ghost" onPress={() => setSettingsOpen(true)} testID="kitchen-settings-open" /> : null}{canCreate ? <Button label={`Add ${intakeStage}`} icon="plus" onPress={() => setCreateOpen(true)} testID={visitIntake ? "kitchen-create-visit" : "kitchen-create"} /> : null}</View>}>
    <View style={{ width: "100%", minWidth: 0, gap: isPhone ? 10 : isTablet ? 16 : 28 }}>
      <NavigationLink href={"/kitchen" as any} testID="kitchen-dashboard-link" style={{ minHeight: 44, justifyContent: "center" }}><Text style={[type.bodyStrong, { color: colors.brand }]}>← Kitchen dashboard</Text></NavigationLink>
      {intakeNotice ? <Alert tone="info" title={visitIntake ? "Visit saved" : "Lead saved"} description={intakeNotice} /> : null}
      <ProjectList key={path} page={reviewPending ? "review" : page} stage={stage} values={values} setValues={setValues} returnTo={returnTo} search={search} setSearch={setSearch} retry={retry} onRetry={() => setRetry(value => value + 1)} canExport={canExport} />
    </View>
    {page === "stage" && (stage === "lead" || visitIntake) ? <Sheet scroll visible={createOpen} width={isTablet ? 640 : undefined} onClose={() => requestCreateClose.current ? requestCreateClose.current() : closeCreate()} title={`Add ${intakeStage}`} testID={visitIntake ? "kitchen-create-visit-sheet" : "kitchen-create-sheet"}>
      {!createAccess ? <ErrorState title={`${STAGE_LABELS[intakeStage]} creation access required`} /> : policyError ? <ErrorState title="Kitchen setup unavailable" subtitle={policyError} onRetry={() => setRetry(value => value + 1)} /> : !policy ? <LoadingState label="Checking Kitchen setup…" /> : createOpen ? <CreateProjectForm key={`${staff?.id || "signed-out"}:${intakeStage}`} stage={intakeStage} onRegisterClose={handler => { requestCreateClose.current = handler; }} onClose={() => closeCreate()} onCreated={project => {
        if (project.access_handoff || visitIntake) {
          setIntakeNotice(project.access_handoff
            ? `The ${intakeStage} is saved. The project is now in ${STAGE_LABELS[project.stage]}.`
            : `${project.customer.name} is saved in ${STAGE_LABELS[project.stage]}.`);
          setRetry(value => value + 1);
        } else {
          router.push(url(`/kitchen/${project.id}/stages/${kitchenDisplayStage(project.stage)}`, { returnTo: path }) as any);
        }
        closeCreate(visitIntake && !project.access_handoff ? project.reference : undefined);
      }} /> : null}
    </Sheet> : null}
    <Sheet scroll visible={settingsOpen} onClose={closeSettings} title="Department settings" testID="kitchen-settings-sheet">
      {!owner ? <ErrorState title="Owner access required" /> : policyError ? <ErrorState title="Settings unavailable" subtitle={policyError} onRetry={() => setRetry(value => value + 1)} /> : policy ? <KitchenPolicyEditor policy={policy} workers={workers} workerError={workerError || workersLoading} onSaved={value => { setPolicy(value); setRetry(current => current + 1); }} onReload={() => setRetry(value => value + 1)} /> : <LoadingState label="Loading settings…" />}
    </Sheet>
  </KitchenPageFrame>;
}

function ProjectList({ page, stage, values, setValues, returnTo, search, setSearch, retry, onRetry, canExport }: {
  page: KitchenWorkspacePage;
  stage: KitchenStage;
  values: KitchenCRMTableValues;
  setValues: (patch: Partial<KitchenCRMTableValues>) => void;
  returnTo: string;
  search: string;
  setSearch: (value: string) => void;
  retry: number;
  onRetry: () => void;
  canExport: boolean;
}) {
  const { isPhone, isTablet } = useBp();
  const revision = useKitchenCRMRevision();
  const [previewProjectId, setPreviewProjectId] = useState<string | null>(null);
  const [lostProject, setLostProject] = useState<KitchenCRMProjectRow | null>(null);
  const [restoreProject, setRestoreProject] = useState<KitchenCRMProjectRow | null>(null);
  const [lostReason, setLostReason] = useState("");
  const [contentWidth, setContentWidth] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; data: KitchenCRMProjectPage } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const lostSubmission = useKitchenSubmission();
  const currentPage = /^\d{1,7}$/.test(values.page) ? Math.max(1, Number(values.page)) : 1;
  const activeFollowup = kitchenFollowupTabs.find(tab => tab.value === values.followup)?.value || "all";
  const query: KitchenCRMProjectFilters = {
    search: values.search,
    stage: page === "completed" ? "completed" : page === "stage" || page === "review" ? stage : undefined,
    lost: page === "lost" ? true : undefined,
    duplicate_review: page === "review" ? "pending" : undefined,
    stages_to_confirm: page === "projects" && values.stages_to_confirm === "1" ? true : undefined,
    direction: values.direction === "desc" ? "desc" : "asc",
    city: values.city,
    interior: values.interior,
    interest: KITCHEN_INTERESTS.find(status => status === values.interest),
    date_from: values.date_from,
    date_to: values.date_to,
    followup: page === "projects" ? activeFollowup : undefined,
    page: currentPage,
    limit: LIMIT,
  };
  const queryKey = JSON.stringify(query);
  useFocusEffect(useCallback(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailure(null);
    listKitchenCRMProjects(JSON.parse(queryKey), controller.signal).then(data => {
      if (controller.signal.aborted) return;
      const lastPage = Math.max(1, Math.ceil(data.total / data.limit));
      if (data.page > lastPage) setValues({ page: String(lastPage) });
      setSnapshot({ key: queryKey, data });
    }).catch(error => {
      if (!controller.signal.aborted) setFailure(errorText(error));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
    // A confirmed mutation refreshes the existing query without changing its filters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryKey, retry, revision, setValues]));
  const result = snapshot?.key === queryKey ? snapshot.data : null;
  const rows = result ? Array.from(new Map(result.rows.map(project => [project.id, project])).values()) : [];
  const projectHref = (project: KitchenCRMProjectRow) => url(`/kitchen/${encodeURIComponent(project.id)}/stages/${kitchenDisplayStage(project.stage)}`, { details: "1", returnTo });
  const change = (patch: Partial<KitchenCRMTableValues>) => setValues({ ...patch, page: "1" });
  const reset = () => { setSearch(""); setValues(defaultCRMTableValues); };

  const compact = isPhone || isTablet || contentWidth < 740;
  const wideCards = isTablet && contentWidth >= 600;
  return <View onLayout={event => setContentWidth(event.nativeEvent.layout.width)} style={{ gap: 12, minWidth: 0 }}>
    {page === "review" ? <Text style={type.bodyMuted}>Confirm a distinct project or mark a duplicate lead Lost. The original record and customer stay intact.</Text> : null}
    {query.stages_to_confirm ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.sm }}><Text style={type.bodyStrong}>Stages to confirm</Text><Button label="Clear stage confirmation filter" variant="ghost" size="sm" onPress={() => change({ stages_to_confirm: "" })} /></View> : null}
    {canExport ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <KitchenWorkbookExport />
      {page === "completed" ? <Button label="Export" icon="download" variant="secondary" loading={exporting} onPress={() => {
        setExporting(true);
        setExportError(null);
        void downloadApiFile(kitchenProjectsApi.exportPath({ search: values.search }), "kitchen-completed.csv", "completed projects CSV", KITCHEN_FLOOR_ID).catch(error => setExportError(errorText(error))).finally(() => setExporting(false));
      }} testID="kitchen-completed-export" /> : null}
    </View> : null}
    {exportError ? <Alert tone="error" title="Export unavailable" description={`${exportError} Try Export again.`} /> : null}
    <KitchenCRMTableFilters values={values} search={search} onSearch={setSearch} onChange={change} result={snapshot?.data || null} dateLabel={snapshot?.data.date_label || "Date / Date Range"} onReset={reset} compact={isPhone} />
    {page === "projects" ? <NavigationTabs value={activeFollowup} onChange={followup => change({ followup })} accessibilityLabel="Follow-up status" testID="kitchen-project-followups" options={kitchenFollowupTabs.map(tab => ({ ...tab, count: snapshot?.data.followup_counts?.[tab.value] }))} /> : null}
    {failure ? <ErrorState title="Projects unavailable" subtitle={failure} onRetry={onRetry} /> : null}
    {loading && !result ? <LoadingState label="Loading Kitchen projects…" /> : null}
    {result ? <>
      {rows.length ? <KitchenCRMTable rows={rows} compact={compact} wideCards={wideCards} getHref={projectHref} onRestore={setRestoreProject} onPreview={project => setPreviewProjectId(project.id)}
        markLostAllowed={page === "stage" && (stage === "visit" || stage === "quotation")}
        onMarkLost={project => { lostSubmission.clearFeedback(); setLostReason(""); setLostProject(project); }}
        onInterest={project => {
          setSnapshot(previous => previous && { ...previous, data: { ...previous.data, rows: previous.data.rows.map(row =>
            row.id === project.id && row.version <= project.version ? { ...row, version: project.version, interest_status: project.interest_status } : row) } });
        }} /> : <EmptyState title={page === "review" ? "No duplicate reviews waiting" : "No matching projects"} subtitle="Adjust the filters or check another Kitchen stage." />}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: spacing.sm }}>
        <Text accessibilityLiveRegion="polite" style={type.caption}>Showing {rows.length ? (result.page - 1) * result.limit + 1 : 0}–{rows.length ? (result.page - 1) * result.limit + rows.length : 0} of {result.total} projects</Text>
        {result.total > result.limit ? <View style={{ flexDirection: "row", gap: 8 }}>
          <Button label="Previous" variant="secondary" size="sm" disabled={result.page <= 1 || loading} onPress={() => setValues({ page: String(result.page - 1) })} />
          <Button label="Next" variant="secondary" size="sm" disabled={result.page * result.limit >= result.total || loading} onPress={() => setValues({ page: String(result.page + 1) })} />
        </View> : null}
      </View>
    </> : null}
    <KitchenCRMProjectDrawer projectId={previewProjectId} returnTo={returnTo} onClose={() => setPreviewProjectId(null)} />
    <Sheet scroll visible={Boolean(lostProject)} onClose={() => { if (!lostSubmission.busy) setLostProject(null); }} title="Mark customer as lost" testID="kitchen-list-lost-sheet">
      <View style={{ gap: spacing.md }}>
        <Text style={type.body}>{lostProject?.customer.name}</Text>
        <TextField label="Lost reason" value={lostReason} onChangeText={setLostReason} multiline testID="kitchen-list-lost-reason" />
        <ErrorNotice error={lostSubmission.error} stale={lostSubmission.stale} onReload={() => { setLostProject(null); lostSubmission.clearFeedback(); onRetry(); }} />
        <Button label="Mark customer as lost" variant="danger" disabled={!lostReason.trim()} loading={lostSubmission.busy} testID="kitchen-list-confirm-lost" onPress={() => {
          if (!lostProject) return;
          const reason = lostReason.trim();
          void lostSubmission.submit({ id: lostProject.id, version: lostProject.version, reason },
            key => kitchenProjectsApi.command(lostProject.id, lostProject.version, key, "mark_lost", { reason }), () => { setLostProject(null); onRetry(); });
        }} />
      </View>
    </Sheet>
    {restoreProject ? <KitchenRestoreProject key={restoreProject.id} project={restoreProject} onClose={() => setRestoreProject(null)} onSaved={() => { setRestoreProject(null); onRetry(); }} /> : null}
  </View>;
}

const newVisit = (): KitchenVisit => ({ status: "Visited", visit_date: kitchenToday() });

function CreateProjectForm({ stage, onClose, onRegisterClose, onCreated }: { stage: KitchenIntakeStage; onClose: () => void; onRegisterClose: (handler: () => void) => void; onCreated: (project: KitchenProject) => void }) {
  const { staff } = useAuth();
  const visitIntake = stage === "visit";
  const { isPhone, isTablet } = useBp();
  const canCreateReferrer = useActionAccess("kitchen_lead", "create");
  const restrictedVisit = visitIntake && staff?.role !== "owner" && hasGrantAccess(staff?.access_grants, KITCHEN_FLOOR_ID, "kitchen_restricted");
  const [initialVisit] = useState(newVisit);
  const [visit, setVisit] = useState(initialVisit);
  const [interest, setInterest] = useState<KitchenInterest | "">("");
  const [city, setCity] = useState("");
  const [separateCustomer, setSeparateCustomer] = useState(false);
  const [assignee, setAssignee] = useState("");
  const [customer, setCustomer] = useState<KitchenCustomer | null>(null);
  const [existingMode, setExistingMode] = useState(false);
  const [identitySearch, setIdentitySearch] = useState(false);
  const [identitySource, setIdentitySource] = useState<{ id: string; floor: string }>();
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [customerAddress, setCustomerAddress] = useState("");
  const [initialLeadDate, setInitialLeadDate] = useState(kitchenToday);
  const [duplicates, setDuplicates] = useState<{ reference: string }[]>([]);
  const [duplicateError, setDuplicateError] = useState(false);
  const [query, setQuery] = useState("");
  const [customers, setCustomers] = useState<KitchenPage<KitchenCustomer> | null>(null);
  const [customerPage, setCustomerPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [customerError, setCustomerError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [lead, setLead] = useState<KitchenLead>(() => ({ status: "New", lead_date: kitchenToday() }));
  const submission = useKitchenLeadSubmission(staff?.id || "", stage);
  const locked = !submission.ready || submission.busy || submission.uncertain || submission.confirmed;
  useEffect(() => {
    const restored = submission.restored;
    if (!restored) return;
    const body = restored.body;
    setAssignee(body.assigned_to || ""); setLead(body.lead);
    setInitialLeadDate(body.lead.lead_date || kitchenToday());
    setExistingMode(Boolean(body.customer_id)); setCustomer(body.customer_id ? restored.customerSnapshot : null);
    setCustomerName(body.customer?.name || ""); setCustomerPhone(body.customer?.phone || "");
    setCustomerAddress(body.customer_address || body.customer?.address || "");
    setCity(body.customer?.city || ""); setInterest(body.interest_status || "");
    if (body.visit) setVisit(body.visit);
    setSeparateCustomer(Boolean(body.separate_customer));
    setIdentitySource(body.identity_source_customer_id && body.identity_source_floor_id
      ? { id: body.identity_source_customer_id, floor: body.identity_source_floor_id } : undefined);
  }, [submission.restored]);
  const dirty = Boolean(assignee || customer || customerName || customerPhone || customerAddress || query || Object.entries(lead).some(([key, value]) => key === "status" ? value !== "New" : key === "lead_date" ? value !== initialLeadDate : Boolean(value)));
  const visitDirty = visitIntake && Boolean(city || interest || JSON.stringify(visit) !== JSON.stringify(initialVisit));
  const { allowLeave } = useKitchenExitGuard({ dirty: dirty || visitDirty, scope: `/kitchen/stages/${stage}` });
  const reset = () => { submission.reset(); setAssignee(""); setCustomer(null); setCustomerName(""); setCustomerPhone(""); setCustomerAddress(""); setInitialLeadDate(kitchenToday()); setLead({ status: "New", lead_date: kitchenToday() }); setQuery(""); setExistingMode(false); setIdentitySource(undefined); setCity(""); setInterest(""); setVisit(initialVisit); setSeparateCustomer(false); };
  const close = () => {
    if (submission.isPending()) return;
    if (submission.uncertain || submission.confirmed) { submission.setError(`The previous ${stage} may already be saved. Confirm it before closing this form.`); return; }
    const discard = () => { reset(); allowLeave(); onClose(); };
    if (!dirty && !visitDirty) { onClose(); return; }
    const message = `Discard this unsaved ${stage}?`;
    if (Platform.OS === "web") { if (window.confirm(message)) discard(); }
    else NativeAlert.alert(`Unsaved ${stage}`, message, [{ text: "Keep editing", style: "cancel" }, { text: "Discard", style: "destructive", onPress: discard }]);
  };
  onRegisterClose(close);
  useEffect(() => {
    const controller = new AbortController();
    setDuplicates([]); setDuplicateError(false);
    if (customer) kitchenProjectsApi.duplicates(customer.id, controller.signal)
      .then(value => { if (!controller.signal.aborted) setDuplicates(value.rows); })
      .catch(() => { if (!controller.signal.aborted) setDuplicateError(true); });
    return () => controller.abort();
  }, [customer]);
  useEffect(() => {
    const controller = new AbortController();
    if (!existingMode) return () => controller.abort();
    setLoading(true); setCustomerError(null); setCustomers(null);
    const timer = setTimeout(() => { kitchenProjectsApi.customers(query, customerPage, controller.signal)
      .then(value => { if (!controller.signal.aborted) setCustomers(value); })
      .catch(error => { if (!controller.signal.aborted) setCustomerError(errorText(error)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); }); }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [query, customerPage, retry, existingMode]);
  const name = customer ? customer.name || "" : customerName;
  const phone = customer ? customer.phone || "" : customerPhone;
  const address = customer?.address?.trim() ? customer.address : customerAddress;
  const submit = (source?: { id: string; floor: string }, separate = false) => {
    setIdentitySearch(false);
    setIdentitySource(source);
    setSeparateCustomer(separate);
    if (existingMode && !customer) { submission.setError("Select an existing customer or choose New customer."); return; }
    if (!name.trim() || !phone.trim() || !address.trim()) { submission.setError("Customer name, phone number and address are required."); return; }
    if (visitIntake && !visit.visit_date) { submission.setError("Enter the showroom visit date."); return; }
    const body = { ...(assignee ? { assigned_to: assignee } : {}), ...(customer ? { customer_id: customer.id, ...(!customer.address?.trim() ? { customer_address: address.trim() } : {}) } : { customer: { name: name.trim(), phone: phone.trim(), address: address.trim(), ...(visitIntake && city.trim() ? { city: city.trim() } : {}) } }),
      ...(source ? { identity_source_customer_id: source.id, identity_source_floor_id: source.floor } : {}), lead,
      ...(visitIntake ? { visit, interest_status: interest || null, ...(separate ? { separate_customer: true } : {}) } : {}) };
    void submission.submit(body, project => { allowLeave(); onCreated(project); reset(); }, customer);
  };
  const save = () => {
    if (customer) submit();
    else if (submission.uncertain || submission.confirmed) submit(identitySource, separateCustomer);
    else if (name.trim() && phone.trim() && address.trim()) setIdentitySearch(true);
  };
  return <View testID="kitchen-create-page" style={{ width: "100%", maxWidth: 760 }}>
    <View style={{ gap: isPhone ? 14 : isTablet ? 16 : 24 }}>
      {visitIntake ? null : <Text style={type.bodyMuted}>Enter the customer once. Their details follow this project through all eight stages.</Text>}
      {!submission.ready ? <View style={{ gap: spacing.sm }}>{submission.error ? <Button label={`Retry ${stage} recovery`} variant="secondary" onPress={submission.retryRecovery} testID="kitchen-create-recovery-retry" /> : <LoadingState label={`Checking previous ${stage} submission…`} />}</View> : null}
      {!visitIntake ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}><KitchenOption label="New customer" active={!existingMode} disabled={locked} onPress={() => { if (existingMode) { setExistingMode(false); setCustomer(null); setCustomerAddress(""); } }} testID="kitchen-new-customer" /><KitchenOption label="Existing customer" active={existingMode} disabled={locked} onPress={() => { if (!existingMode) { setExistingMode(true); setCustomerAddress(""); } }} testID="kitchen-existing-customer" /></View> : null}
      {!existingMode ? <>
        <KitchenFieldRow stack={!isTablet} gap={isPhone ? 14 : isTablet ? 16 : 24}>
          <TextField containerStyle={isTablet ? { flex: 1 } : undefined} label="Customer name (required)" value={customerName} onChangeText={setCustomerName} editable={!locked} testID="kitchen-customer-name" />
          <TextField containerStyle={isTablet ? { flex: 1 } : undefined} label="Phone number (required)" value={customerPhone} onChangeText={setCustomerPhone} keyboardType="phone-pad" editable={!locked} testID="kitchen-customer-phone" />
        </KitchenFieldRow>
        <KitchenFieldRow stack={!isTablet || !visitIntake} gap={isPhone ? 14 : isTablet ? 16 : 24}>
          <TextField containerStyle={isTablet && visitIntake ? { flex: 1 } : undefined} label="Address (required)" value={customerAddress} onChangeText={setCustomerAddress} editable={!locked} multiline testID="kitchen-customer-address" />
          {visitIntake ? <TextField containerStyle={isTablet ? { flex: 1 } : undefined} label="City" value={city} onChangeText={setCity} editable={!locked} testID="kitchen-customer-city" /> : null}
        </KitchenFieldRow>
      </> : null}
      {existingMode ? customer ? <KitchenPanel title={customer.name}><Text style={type.body}>{formatPhone(customer.phone) || "No phone recorded"}</Text>{customer.address?.trim() ? <Text style={type.body}>Address: {customer.address}</Text> : <TextField label="Address (required)" value={customerAddress} onChangeText={setCustomerAddress} editable={!locked} multiline helper="Saved to this customer's missing address when the lead is created." testID="kitchen-existing-customer-address" />}{customer.referrer_id ? <Text style={type.body}>Architect / Interior: {referrerLabel(customer)}</Text> : null}<Button label="Choose another customer" variant="secondary" disabled={locked} onPress={() => { setCustomer(null); setCustomerAddress(""); }} /></KitchenPanel> : <>
        <SearchField placeholder="Search customer name or phone" accessibilityLabel="Choose customer" value={query} onChangeText={value => { setQuery(value); setCustomerPage(1); }} testID="kitchen-customer" />
        {loading ? <LoadingState label="Loading customers…" /> : customerError ? <ErrorState title="Customer directory unavailable" subtitle={customerError} onRetry={() => setRetry(value => value + 1)} /> : !customers?.rows.length ? <Text style={type.bodyMuted}>No customers match. Choose New customer to record this enquiry here.</Text> : <>
          {customers.rows.map(value => <Button key={value.id} label={`${value.name}${value.phone ? ` · ${formatPhone(value.phone)}` : ""}`} variant="secondary" testID={`kitchen-customer-${value.id}`} onPress={() => { setCustomer(value); setCustomerAddress(""); }} />)}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}><Button label="Previous customers" variant="ghost" disabled={customerPage <= 1} onPress={() => setCustomerPage(value => value - 1)} /><Button label="More customers" variant="ghost" disabled={customerPage * 20 >= customers.total} onPress={() => setCustomerPage(value => value + 1)} /></View>
        </>}
      </> : null}
      {duplicates.length ? <Alert tone="warning" title="Possible matching projects" description={`Review ${duplicates.map(row => row.reference).join(", ")}. The lead will require owner review before conversion, even if it is a legitimate separate project.`} /> : null}
      {duplicateError ? <Alert tone="warning" title="Matching projects could not be checked" description="The server will check for possible duplicates when the lead is created. Any matches require owner review before conversion." /> : null}
      {customer && (!customer.name.trim() || !customer.phone?.trim()) ? <Alert tone="warning" title="Customer name and phone number required" description="Update the existing customer in the customer directory, then select it again." /> : null}
      <>
      {staff?.role === "owner" ? <AssigneeChoice value={assignee} onChange={setAssignee} disabled={locked} testID="kitchen-create-assignee" /> : null}
      <LeadFields value={lead} onChange={setLead} disabled={locked} prefix="kitchen-create-lead" visitIntake={visitIntake} allowCreateReferrer={!visitIntake || canCreateReferrer} showPrivateDetails={!restrictedVisit} />
      {visitIntake ? <>
        <Choice label="Interest status" value={interest} values={KITCHEN_INTERESTS} onChange={setInterest} disabled={locked} testID="kitchen-intake-interest" />
        <KitchenDateField label="Visit date" value={visit.visit_date || ""} onChange={visit_date => setVisit({ ...visit, visit_date: visit_date || null })} disabled={locked} testID="kitchen-intake-visit-date" />
        <Choice label="Showroom visit status" value={visit.status} values={["Scheduled", "Visited", "Follow-up Required"]} onChange={status => setVisit({ ...visit, status })} disabled={locked} testID="kitchen-intake-visit-status" />
        <Choice label="Display / model interested in" value={visit.display_model || ""} values={["GI", "SS", "Other", "Wardrobe"]} onChange={display_model => setVisit({ ...visit, display_model })} disabled={locked} testID="kitchen-intake-visit-display" />
        {!restrictedVisit ? <TextField label="Visit notes" value={visit.notes || ""} onChangeText={notes => setVisit({ ...visit, notes })} editable={!locked} multiline testID="kitchen-intake-visit-notes" /> : null}
      </> : null}
      <ErrorNotice error={submission.error} />
      {submission.uncertain ? <Alert tone="info" title={`Confirm the previous ${stage}`} description="Retry checks the original submission. Your entries are kept until its outcome is confirmed." /> : null}
      <View style={{ flexDirection: isPhone || isTablet ? "row" : "column", flexWrap: "wrap", gap: isPhone || isTablet ? spacing.sm : 24 }}>
      <Button label={submission.confirmed ? `Open saved ${stage}` : submission.uncertain ? `Retry previous ${stage}` : visitIntake ? "Save visit" : "Create lead"} onPress={save} loading={submission.busy} disabled={!name.trim() || !phone.trim() || !address.trim() || (existingMode && !customer) || (visitIntake && !visit.visit_date) || !submission.ready || submission.busy} testID="kitchen-create-submit" />
      <Button label="Cancel" variant="secondary" disabled={locked} onPress={close} />
      </View>
      </>
      {identitySearch ? <CustomerIdentityChoice name={name.trim()} phone={phone.trim()} autoContinueIfNoMatches
        onClose={() => setIdentitySearch(false)} onSeparate={hasMatches => submit(undefined, visitIntake && hasMatches)}
        onSelect={match => submit({ id: match.id, floor: match.floor_id })} /> : null}
    </View>
  </View>;
}
