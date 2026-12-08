import { createElement, useEffect, useRef, useState } from "react";
import { Linking, Platform, Pressable, View, type ViewStyle } from "react-native";
import { useIsFocused } from "@react-navigation/native";
import { useLocalSearchParams } from "expo-router";
import Feather from "@expo/vector-icons/Feather";
import { Text } from "@/src/components/AppText";
import { Alert, ErrorState, LoadingState } from "@/src/components/ds";
import { useBp } from "@/src/design/responsive";
import { NavigationTabs } from "@/src/design/NavigationTabs";
import { NavigationLink } from "@/src/design/NavigationLink";
import { Menu } from "@/src/design/navigationControls";
import { useModuleAccess } from "@/src/hooks/use-permissions";
import { STAGE_LABELS } from "@/src/api/kitchenProjects";
import {
  KITCHEN_REMINDER_TABS, kitchenRemindersApi, invalidateKitchenReminders, reminderScheduleLabel,
  useKitchenReminderRevision, type KitchenReminder, type KitchenReminderCounts, type KitchenReminderMember, type KitchenReminderTab,
} from "@/src/api/kitchenReminders";
import { KitchenButton as Button, KitchenTextField as TextField, kitchenColors as colors, kitchenType as type } from "./KitchenPrimitives";
import { KitchenCRMProjectDrawer } from "./KitchenCRMProjectDrawer";
import { KitchenInterestSelect } from "./KitchenInterestSelect";
import { KitchenPostponeForm } from "./KitchenReminderForm";
import { KitchenFloor, KitchenPage } from "./shared";

const tabs = Object.entries(KITCHEN_REMINDER_TABS) as [KitchenReminderTab, string][];
const panel = { backgroundColor: colors.surfaceSecondary, borderColor: colors.border, borderWidth: 1, borderRadius: 8 } as const;
const phoneHelp = "No valid mobile number is saved for this customer.";

function indianMobile(phone: string | null) {
  if (!phone || !/^\+?[\d\s().-]+$/.test(phone.trim())) return null;
  let digits = phone.replace(/\D/g, "");
  if (digits.length === 14 && digits.startsWith("0091")) digits = digits.slice(4);
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

function ContactButtons({ phone, onError }: { phone: string | null; onError: (message: string) => void }) {
  const mobile = indianMobile(phone);
  const actions = [
    { title: "Call", href: mobile && `tel:+91${mobile}`, color: "#1D4ED8", fill: "#EFF6FF" },
    { title: "WhatsApp", href: mobile && `https://wa.me/91${mobile}`, color: "#166534", fill: "#F0FDF4" },
  ];
  return <View style={{ gap: 2 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {actions.map(action => {
        const appearance = { minHeight: 44, minWidth: 72, paddingHorizontal: 11, alignItems: "center" as const,
          justifyContent: "center" as const, borderWidth: 1, borderColor: action.color, borderRadius: 7, backgroundColor: action.fill };
        if (Platform.OS === "web") {
          const style = { display: "inline-flex", minHeight: 44, minWidth: 72, alignItems: "center", justifyContent: "center",
            padding: "0 11px", border: `1px solid ${action.color}`, borderRadius: 7, background: action.fill, color: action.color,
            textDecoration: "none", fontSize: 14, fontWeight: 600, opacity: action.href ? 1 : 0.6, boxSizing: "border-box" };
          return action.href
            ? createElement("a", { key: action.title, href: action.href, style,
              ...(action.title === "WhatsApp" ? { target: "_blank", rel: "noopener noreferrer" } : {}) }, action.title)
            : createElement("button", { key: action.title, type: "button", disabled: true, title: phoneHelp,
              "aria-label": `${action.title}. ${phoneHelp}`, style }, action.title);
        }
        return <Pressable key={action.title} disabled={!action.href} accessibilityState={{ disabled: !action.href }}
          accessibilityRole="link" accessibilityLabel={action.title} accessibilityHint={!action.href ? phoneHelp : undefined}
          onPress={() => { if (action.href) void Linking.openURL(action.href).catch(() => onError(`Could not open ${action.title} on this device.`)); }}
          style={[appearance, { opacity: action.href ? 1 : 0.6 }]}>
          <Text style={[type.bodyStrong, { fontSize: 14, color: action.color }]}>{action.title}</Text>
        </Pressable>;
      })}
    </View>
    {!mobile ? <Text style={type.caption}>Mobile number unavailable</Text> : null}
  </View>;
}

function ReminderRow({ row, onOpen }: { row: KitchenReminder; onOpen: (projectId: string) => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reschedule, setReschedule] = useState(false);
  const [focused, setFocused] = useState(false);
  const pending = useRef(false);
  const { isPhone } = useBp();
  const completed = row.category === "completed";
  const disabled = completed || !row.can_update || busy;
  const complete = async () => {
    if (disabled || pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try {
      await kitchenRemindersApi.complete(row.project_id, row.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The follow-up was not marked complete.");
    } finally {
      pending.current = false; setBusy(false);
    }
  };
  const customer = row.customer_name || "Customer";
  const dueColor = row.category === "overdue" ? "#991B1B" : colors.onSurfaceSecondary;
  return <View testID={`kitchen-reminder-${row.id}`} style={{
    flexDirection: "row", gap: isPhone ? 6 : 12, paddingVertical: 14, paddingHorizontal: isPhone ? 8 : 16,
    borderBottomColor: colors.border, borderBottomWidth: 1,
  }}>
    <Pressable accessibilityRole="checkbox" accessibilityLabel={`Complete follow-up for ${customer}`}
      accessibilityState={{ checked: completed, disabled, busy }} aria-checked={completed} disabled={disabled} onPress={complete}
      onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      style={({ pressed }) => ({
        alignItems: "center", justifyContent: "center", minWidth: 44, minHeight: 44, alignSelf: "flex-start",
        borderRadius: 8, backgroundColor: pressed ? colors.brandTint : "transparent",
        ...(Platform.OS === "web" && focused ? { outlineStyle: "solid", outlineColor: colors.focusRing, outlineWidth: 2 } : {}),
      } as ViewStyle)}>
      <View style={{ width: 22, height: 22, borderRadius: 11, borderColor: completed ? colors.brand : colors.controlBorder, borderWidth: 1.4,
        backgroundColor: completed ? colors.brand : "transparent", justifyContent: "center", alignItems: "center", opacity: row.can_update || completed ? 1 : 0.6 }}>
        {completed ? <Feather name="check" color="#fff" size={14} /> : null}
      </View>
    </Pressable>
    <View style={{ flex: 1, minWidth: 0, gap: 8 }}>
      <View style={{ flexDirection: isPhone ? "column" : "row", alignItems: isPhone ? "stretch" : "flex-start", justifyContent: "space-between", gap: 10 }}>
        <View style={{ flex: isPhone ? undefined : 1, minWidth: 0, gap: 3 }}>
          <Text style={type.bodyStrong}>{row.next_action || "Follow-up"}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8 }}>
            <Pressable accessibilityRole="button" accessibilityLabel={`Open project details for ${customer}`}
              onPress={() => onOpen(row.project_id)} style={{ minHeight: 44, justifyContent: "center" }}>
              <Text style={[type.bodyStrong, { color: "#1D4ED8", fontSize: 14 }]}>{customer}</Text>
            </Pressable>
            <Text style={type.caption}>· {STAGE_LABELS[row.stage]} · Follow-up</Text>
          </View>
          {row.notes ? <Text style={[type.bodySm, { color: colors.onSurfaceSecondary }]}>{row.notes}</Text> : null}
          <Text style={[type.captionStrong, { color: dueColor }]}>{reminderScheduleLabel(row)}{row.category === "overdue" ? " · Overdue" : ""}</Text>
        </View>
        <View style={{ alignItems: isPhone ? "flex-start" : "flex-end", gap: 7 }}>
          <ContactButtons phone={row.customer_phone} onError={setError} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: isPhone ? "flex-start" : "flex-end", alignItems: "center", gap: 8 }}>
            <KitchenInterestSelect projectId={row.project_id} version={row.version} value={row.interest} editable={row.can_update}
              label={`Interest status for ${customer}`} onSaved={invalidateKitchenReminders} />
            {row.can_update && !completed && !reschedule ? <Button label="Reschedule" variant="ghost" size="sm"
              onPress={() => setReschedule(true)} /> : null}
          </View>
        </View>
      </View>
      {error ? <Alert title="Follow-up action unavailable" description={error} tone="error" /> : null}
      {reschedule ? <KitchenPostponeForm reminder={row} onCancel={() => setReschedule(false)} onSaved={() => setReschedule(false)} /> : null}
    </View>
  </View>;
}

export function KitchenFollowups() {
  return <KitchenFloor><Workspace /></KitchenFloor>;
}

function Workspace() {
  const focused = useIsFocused();
  const { tab: routeTab } = useLocalSearchParams<{ tab?: string }>();
  const selected = tabs.find(([value]) => value === routeTab)?.[0];
  const [tab, setTab] = useState<KitchenReminderTab>(selected ?? "today");
  const [search, setSearch] = useState("");
  const [assignee, setAssignee] = useState("");
  const [members, setMembers] = useState<KitchenReminderMember[]>([]);
  const [teamError, setTeamError] = useState("");
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<KitchenReminder[]>([]);
  const [counts, setCounts] = useState<KitchenReminderCounts>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  const [projectId, setProjectId] = useState<string | null>(null);
  const revision = useKitchenReminderRevision();
  const { isPhone } = useBp();
  const canViewLeads = useModuleAccess()("kitchen-lead");
  const limit = 25;

  useEffect(() => { if (selected) { setTab(selected); setPage(1); } }, [selected]);
  useEffect(() => {
    if (!focused) return;
    const controller = new AbortController();
    void kitchenRemindersApi.members(undefined, controller.signal).then(value => {
      if (!controller.signal.aborted) { setMembers(value.rows); setTeamError(""); }
    }, cause => {
      if (!controller.signal.aborted) setTeamError(cause instanceof Error ? cause.message : "Try loading the team again.");
    });
    return () => controller.abort();
  }, [focused, retry]);
  useEffect(() => {
    if (!focused) return;
    const controller = new AbortController();
    setLoading(true); setError("");
    const timeout = setTimeout(() => {
      void kitchenRemindersApi.list({ tab, search, assignee, page, limit }, controller.signal).then(value => {
        if (controller.signal.aborted) return;
        if (!value.rows.length && page > 1) {
          setPage(Math.max(1, Math.ceil(value.total / limit)));
          return;
        }
        setRows(value.rows); setCounts(value.counts);
      }, cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Try loading follow-ups again.");
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, search ? 180 : 0);
    return () => { clearTimeout(timeout); controller.abort(); };
  }, [focused, tab, search, assignee, page, retry, revision]);

  const total = counts?.[tab] ?? 0;
  const teamLabel = members.find(member => member.id === assignee)?.name || "All team members";
  const changeTab = (next: KitchenReminderTab) => { if (next !== tab) { setRows([]); setTab(next); setPage(1); } };
  const changeSearch = (value: string) => { setRows([]); setSearch(value); setPage(1); };
  const changeAssignee = (value: string) => { if (value !== assignee) { setRows([]); setAssignee(value); setPage(1); } };
  const changePage = (value: number) => { setRows([]); setPage(value); };
  return <><KitchenPage overline="KITCHEN WORKSPACE" title="Follow-ups"
    subtitle="Recorded discussions, dated reminders and next steps waiting for a date." customerSearch={false}
    contentStyle={{ gap: 14 }} right={canViewLeads ? <NavigationLink href="/kitchen/stages/lead"
      style={({ hovered }) => ({ minHeight: 44, borderWidth: 1, borderColor: colors.border, backgroundColor: hovered ? colors.brandTint : colors.surfaceSecondary,
        borderRadius: 8, flexDirection: "row", alignItems: "center", paddingHorizontal: 13, gap: 8 })}>
      <Feather name="users" size={16} color={colors.onSurface} /><Text style={type.bodyStrong}>View leads</Text>
    </NavigationLink> : null}>
    <View style={[panel, { paddingHorizontal: 12, paddingTop: 10, gap: 4, minWidth: 0 }]} testID="kitchen-followup-toolbar">
      <View style={{ flexDirection: isPhone ? "column" : "row", gap: 8, alignItems: isPhone ? "stretch" : "center" }}>
        <TextField containerStyle={{ flex: isPhone ? undefined : 1 }} value={search} onChangeText={changeSearch}
          maxLength={250} leftIcon="search" placeholder="Search customer or next step…" testID="kitchen-reminder-search" />
        <Menu triggerLabel={`Filter team member: ${teamLabel}`} triggerTestID="kitchen-reminder-team"
          items={[{ label: "All team members", onPress: () => changeAssignee("") },
            ...members.map(member => ({ label: member.name, onPress: () => changeAssignee(member.id) }))]}>
          <View style={{ minHeight: 48, borderWidth: 1, borderColor: colors.controlBorder, borderRadius: 8,
            paddingHorizontal: 10, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <Text style={type.bodySm}>{teamLabel}</Text><Feather name="chevron-down" size={16} color={colors.onSurfaceMuted} />
          </View>
        </Menu>
      </View>
      {teamError ? <Alert title="Team filter unavailable" description={teamError} tone="error"
        action={<Button label="Retry" variant="ghost" onPress={() => setRetry(value => value + 1)} />} /> : null}
      <NavigationTabs options={tabs.map(([key, label]) => ({ value: key, label, count: counts?.[key] }))}
        value={tab} onChange={changeTab} testID="kitchen-reminder-tabs" accessibilityLabel="Follow-up status" wrap={isPhone} />
    </View>
    <View style={[panel, { overflow: "hidden" }]} testID="kitchen-reminder-list">
      {error ? <ErrorState title="Follow-ups unavailable" subtitle={error} onRetry={() => setRetry(value => value + 1)} />
        : !rows.length && loading ? <LoadingState label="Loading follow-ups…" />
        : !rows.length ? <View style={{ padding: 20 }}><Text style={type.bodyMuted}>No follow-ups match this view.</Text></View>
        : rows.map(row => <ReminderRow key={row.id} row={row} onOpen={setProjectId} />)}
      {total > limit ? <View style={{ padding: 12, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Text style={type.caption}>Showing {(page - 1) * limit + 1}–{Math.min(page * limit, total)} of {total} follow-ups</Text>
        <Button label="Previous" variant="secondary" size="sm" disabled={page === 1 || loading} onPress={() => changePage(page - 1)} />
        <Button label="Next" variant="secondary" size="sm" disabled={page * limit >= total || loading} onPress={() => changePage(page + 1)} />
      </View> : null}
    </View>
  </KitchenPage><KitchenCRMProjectDrawer projectId={projectId} onClose={() => setProjectId(null)} /></>;
}
