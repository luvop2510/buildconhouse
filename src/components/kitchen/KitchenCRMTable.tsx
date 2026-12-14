import { createElement, useState, type ReactNode } from "react";
import { Platform, Pressable, View } from "react-native";
import { Text } from "@/src/components/AppText";
import Feather from "@expo/vector-icons/Feather";
import { MobileFilterSection, SearchField, Sheet } from "@/src/components/ds";
import { NavigationLink } from "@/src/design/NavigationLink";
import { Menu } from "@/src/design/navigationControls";
import { KitchenDateField, KitchenOption } from "./KitchenFilters";
import { KitchenButton as Button, kitchenColors as colors, kitchenType as type } from "./KitchenPrimitives";
import { KITCHEN_INTERESTS, KitchenInterestSelect } from "./KitchenInterestSelect";
import { KitchenRestoreButton } from "./KitchenRestoreProject";
import { displayDate } from "./shared";
import type { KitchenCRMProjectPage, KitchenCRMProjectRow, KitchenFollowupTab } from "@/src/api/kitchenCRMProjects";
import type { KitchenProject } from "@/src/api/kitchenProjects";

const columns = [
  { label: "Customer / Project", flex: 1.5 },
  { label: "Contact Number", flex: 1.1 },
  { label: "City", flex: 0.8 },
  { label: "Interior Name", flex: 1 },
  { label: "Status", flex: 0.75 },
  { label: "Action", flex: 1.1 },
] as const;

export const kitchenFollowupTabs: { value: KitchenFollowupTab; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "overdue", label: "Overdue" },
  { value: "upcoming", label: "Upcoming" },
  { value: "no_date", label: "No date set" },
  { value: "completed", label: "Completed" },
  { value: "all", label: "All" },
];

export const defaultCRMTableValues = { search: "", direction: "asc", city: "", interior: "", interest: "", date_from: "", date_to: "", followup: "all", stages_to_confirm: "", page: "1" };
export type KitchenCRMTableValues = typeof defaultCRMTableValues;

function mobileNumber(value?: string | null) {
  if (!value) return "—";
  if (!/^\+?[\d .()-]+$/.test(value.trim())) return value;
  const digits = value.replace(/\D/g, "");
  const local = /^91\d{10}$/.test(digits) ? digits.slice(2) : /^0\d{10}$/.test(digits) ? digits.slice(1) : digits;
  return /^\d{10}$/.test(local) ? `+91 ${local.slice(0, 5)} ${local.slice(5)}` : value;
}

export function KitchenCRMTable({ rows, compact, wideCards, getHref, onInterest, onRestore, onMarkLost, markLostAllowed, onPreview }: {
  rows: KitchenCRMProjectRow[];
  compact: boolean;
  wideCards: boolean;
  getHref: (project: KitchenCRMProjectRow) => string;
  onInterest: (project: KitchenProject) => void;
  onRestore: (project: KitchenCRMProjectRow) => void;
  onMarkLost: (project: KitchenCRMProjectRow) => void;
  markLostAllowed: boolean;
  onPreview: (project: KitchenCRMProjectRow) => void;
}) {
  return <View role="table" aria-label="Kitchen projects" testID="kitchen-compact-list" style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 10, backgroundColor: colors.surfaceSecondary }}>
    {compact ? null : <View role="row" style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 9, backgroundColor: colors.surfaceSubtle, borderTopLeftRadius: 10, borderTopRightRadius: 10 }}>
      {columns.map(({ label, flex }) => <Text role="columnheader" key={label} style={[type.captionStrong, { flex, minWidth: 0 }]}>{label}</Text>)}
    </View>}
    {rows.map((project, index) => {
      const reference = project.reference || project.id;
      const customer = <View key="customer" style={{ gap: 2, minWidth: 0 }}>
        <Text style={[type.bodyStrong, { fontSize: 14 }]}>{project.customer.name}</Text>
        <Text style={type.caption}>{[reference, project.project_type || project.project_name].filter(Boolean).join(" · ")}</Text>
      </View>;
      const phone = mobileNumber(project.customer.phone);
      const city = project.customer.city || "—";
      const interior = project.interior_name || "Direct";
      const status = <KitchenInterestSelect key="interest" projectId={project.id} value={project.interest_status} version={project.version} editable={project.permissions?.can_update === true} label={`Interest status for ${project.customer.name}`} onSaved={onInterest} />;
      const details = <NavigationLink href={getHref(project) as any} accessibilityLabel={`View Details for ${project.customer.name}, ${reference}`} testID={`kitchen-project-${project.id}`}
        style={({ hovered, pressed }) => ({ justifyContent: "center", paddingHorizontal: 10, paddingVertical: 6, minHeight: 44, borderRadius: 7, borderWidth: 1, borderColor: colors.controlBorder, backgroundColor: hovered || pressed ? colors.brandTint : colors.surfaceSecondary })}>
        <Text style={[type.captionStrong, { color: colors.brand }]}>View Details</Text>
      </NavigationLink>;
      const showLifecycleActions = project.permissions?.can_restore || markLostAllowed && project.permissions?.can_update && !project.lifecycle_status;
      const lifecycleActions = <>
        {project.permissions?.can_restore ? <KitchenRestoreButton onPress={() => onRestore(project)} testID={`kitchen-list-restore-${project.id}`} /> : null}
        {markLostAllowed && project.permissions?.can_update && !project.lifecycle_status ? <Button label="Mark customer as lost" size="sm" variant="ghost" testID={`kitchen-list-mark-lost-${project.id}`} onPress={() => onMarkLost(project)} /> : null}
      </>;
      if (compact) return <View key={project.id} role="row" testID={`kitchen-card-${project.id}`} style={{
        flexDirection: wideCards ? "row" : "column", flexWrap: wideCards ? "wrap" : "nowrap", alignItems: wideCards ? "center" : "stretch",
        gap: wideCards ? 12 : 6, paddingHorizontal: 12, paddingVertical: 9, borderTopWidth: index > 0 ? 1 : 0, borderColor: colors.divider,
      }}>
        <View role="cell" style={{ flexDirection: "row", alignItems: "center", flex: wideCards ? 1.25 : undefined, minWidth: 0, gap: 8 }}>
          <View style={{ flex: 1, minWidth: 0 }}>{customer}</View>
          <Pressable accessibilityRole="button" accessibilityLabel={`Project overview for ${project.customer.name}, ${reference}`}
            onPress={() => onPreview(project)} testID={`kitchen-project-overview-${project.id}`}
            style={({ hovered, pressed }) => ({ minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: hovered || pressed ? colors.brandTint : colors.surfaceSubtle })}>
            <Feather accessible={false} name="info" size={19} color={colors.brand} />
          </Pressable>
        </View>
        <View role="cell" style={{ flex: wideCards ? 1 : undefined, minWidth: 0, gap: 2 }}>
          <Text style={type.bodySm}>{phone}</Text>
          <Text style={type.caption}><Text style={type.captionStrong}>City </Text>{city} <Text style={type.captionStrong}>· Interior </Text>{interior}</Text>
        </View>
        <View role="cell" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: wideCards ? "flex-end" : "space-between", gap: 8 }}>
          {status}{details}
        </View>
        {showLifecycleActions && <View role="cell" style={{ flexBasis: wideCards ? "100%" : undefined, flexDirection: "row", flexWrap: "wrap", justifyContent: wideCards ? "flex-end" : "flex-start", gap: 6 }}>{lifecycleActions}</View>}
      </View>;
      const cells: ReactNode[] = [customer, phone, city, interior, status,
        <View key="actions" style={{ alignItems: "flex-start", gap: 5 }}>{details}{lifecycleActions}</View>,
      ];
      return <View key={project.id} role="row" style={{ flexDirection: "row", alignItems: "center", columnGap: 10, paddingHorizontal: 12, paddingVertical: 7, borderTopWidth: 1, borderColor: colors.divider }}>
        {columns.map(({ label, flex }, column) => <View role="cell" key={label} style={{ flex, minWidth: 0, maxWidth: "100%", gap: 2 }}>
          {typeof cells[column] === "string" ? <Text style={type.bodySm}>{cells[column]}</Text> : cells[column]}
        </View>)}
      </View>;
    })}
  </View>;
}

export function KitchenCRMTableFilters({ values, search, onSearch, onChange, result, dateLabel, onReset, compact }: {
  values: KitchenCRMTableValues;
  search: string;
  onSearch: (value: string) => void;
  onChange: (value: Partial<KitchenCRMTableValues>) => void;
  result: KitchenCRMProjectPage | null;
  dateLabel: string;
  onReset: () => void;
  compact: boolean;
}) {
  const [interiorOpen, setInteriorOpen] = useState(false);
  const [interiorSearch, setInteriorSearch] = useState("");
  const [dateOpen, setDateOpen] = useState(false);
  const [dateMode, setDateMode] = useState<"single" | "range">("single");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const interior = [{ id: "", name: "All" }, { id: "direct", name: "Direct" }, ...(result?.interiors || []).filter(option => option.id !== "direct")];
  const visibleInteriors = interior.filter(option => option.name.toLowerCase().includes(interiorSearch.trim().toLowerCase()));
  const interiorName = interior.find(option => option.id === values.interior)?.name || "Selected";
  const showDates = () => {
    setDateMode(values.date_from === values.date_to ? "single" : "range");
    setFrom(values.date_from);
    setTo(values.date_to);
    setDateOpen(true);
  };
  const dateDisplay = values.date_from && values.date_to && values.date_from !== values.date_to
    ? `${displayDate(values.date_from)} – ${displayDate(values.date_to)}`
    : displayDate(values.date_from || values.date_to);
  const validRange = dateMode === "single" ? Boolean(from) : Boolean(from && to && from <= to);
  const fields = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", minWidth: 0, gap: 8 }}>
      <CompactFilter label="Sort" value={values.direction} options={[{ value: "asc", label: "A–Z" }, { value: "desc", label: "Z–A" }]} onChange={direction => onChange({ direction })} />
      <CompactFilter label="City" value={values.city} options={[{ value: "", label: "All" }, ...(result?.cities || []).map(value => ({ value, label: value }))]} onChange={city => onChange({ city })} />
      <Button label={`Interior Name · ${interiorName}`} variant="secondary" size="sm" iconRight="chevron-down" testID="kitchen-interior-filter" onPress={() => { setInteriorSearch(""); setInteriorOpen(true); }} />
      <CompactFilter label="Status" value={values.interest} options={[{ value: "", label: "All" }, ...KITCHEN_INTERESTS.map(value => ({ value, label: value }))]} onChange={interest => onChange({ interest })} />
      <Button label={`${dateLabel}${values.date_from || values.date_to ? ` · ${dateDisplay}` : ""}`} variant="secondary" size="sm" icon="calendar" testID="kitchen-date-filter" onPress={showDates} />
      <Button label="Reset" variant="ghost" size="sm" onPress={onReset} testID="kitchen-reset-filters" />
    </View>
  );
  return <>
    <View accessibilityLabel="Kitchen project filters" testID="kitchen-crm-filters" style={{ flexDirection: compact ? "column" : "row", flexWrap: compact ? "nowrap" : "wrap", alignItems: compact ? "stretch" : "center", gap: 8, minWidth: 0 }}>
      <View style={{ flex: compact ? undefined : 1, minWidth: compact ? 0 : 185 }}><SearchField placeholder="Search name or phone…" accessibilityLabel="Search Kitchen projects" value={search} onChangeText={onSearch} onClear={() => onSearch("")} testID="kitchen-search" /></View>
      {compact ? <MobileFilterSection testID="kitchen-project-filter-fields" initiallyExpanded={false}>{fields}</MobileFilterSection> : fields}
    </View>
    <Sheet visible={interiorOpen} variant="modal" width={460} scroll onClose={() => setInteriorOpen(false)} title="Interior Name">
      <View style={{ gap: 8 }}>
        <SearchField placeholder="Search architects or designers…" accessibilityLabel="Search architects or designers" value={interiorSearch} onChangeText={setInteriorSearch} onClear={() => setInteriorSearch("")} />
        {visibleInteriors.length ? visibleInteriors.map(option => <KitchenOption key={option.id} label={option.name} active={values.interior === option.id} onPress={() => { onChange({ interior: option.id }); setInteriorOpen(false); }} />)
          : <Text style={type.bodyMuted}>No matching architects or designers.</Text>}
      </View>
    </Sheet>
    <Sheet visible={dateOpen} variant="modal" width={460} scroll onClose={() => setDateOpen(false)} title={dateLabel}>
      <View style={{ gap: 12 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <KitchenOption label="Single Date" active={dateMode === "single"} onPress={() => setDateMode("single")} />
          <KitchenOption label="Date Range" active={dateMode === "range"} onPress={() => setDateMode("range")} />
        </View>
        <KitchenDateField label={dateMode === "single" ? "Date" : "From date"} value={from} onChange={setFrom} defaultToToday={false} max={dateMode === "range" ? to || undefined : undefined} testID="kitchen-filter-from" />
        {dateMode === "range" ? <KitchenDateField label="To date" value={to} onChange={setTo} defaultToToday={false} min={from || undefined} testID="kitchen-filter-to" /> : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
          <Button label="Clear date" variant="ghost" onPress={() => { onChange({ date_from: "", date_to: "" }); setDateOpen(false); }} />
          <Button label="Apply date" disabled={!validRange} onPress={() => { onChange({ date_from: from, date_to: dateMode === "single" ? from : to }); setDateOpen(false); }} />
        </View>
      </View>
    </Sheet>
  </>;
}

function CompactFilter({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void }) {
  const current = options.find(option => option.value === value)?.label || value;
  if (Platform.OS === "web") return createElement("select", {
    "aria-label": label, value, "data-testid": `kitchen-filter-${label.toLowerCase()}`,
    onChange: (event: { target: { value: string } }) => onChange(event.target.value),
    style: { boxSizing: "border-box", minHeight: 44, maxWidth: 145, color: colors.onSurface, background: colors.surfaceSecondary, border: `1px solid ${colors.controlBorder}`, borderRadius: 8, padding: "0 8px", font: "inherit", fontSize: "0.8125rem", cursor: "pointer" },
  }, options.map(option => <option key={option.value} value={option.value}>{label} · {option.label}</option>));
  return <Menu align="left" triggerLabel={`${label}, ${current}`} items={options.map(option => ({ label: option.label, onPress: () => onChange(option.value) }))}>
    <View style={{ minHeight: 44, justifyContent: "center", borderWidth: 1, borderColor: colors.controlBorder, borderRadius: 8, paddingHorizontal: 9 }}>
      <Text style={type.captionStrong}>{label} · {current} ▾</Text>
    </View>
  </Menu>;
}
