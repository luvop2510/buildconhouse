import { createElement, useRef, useState } from "react";
import { Platform, View } from "react-native";
import Feather from "@expo/vector-icons/Feather";
import { Text } from "@/src/components/AppText";
import { Menu } from "@/src/design/navigationControls";
import { kitchenProjectsApi, type KitchenInterest, type KitchenProject } from "@/src/api/kitchenProjects";
import { kitchenColors as colors, kitchenType as type } from "./KitchenPrimitives";
import { useKitchenSubmission } from "./shared";

export type { KitchenInterest } from "@/src/api/kitchenProjects";

export const KITCHEN_INTERESTS = ["Hot", "Warm", "Cold", "Final"] as const;
export const KITCHEN_INTEREST_COLORS = {
  Hot: { background: "#FEE2E2", text: "#991B1B" },
  Warm: { background: "#FEF3C7", text: "#92400E" },
  Cold: { background: "#DBEAFE", text: "#1E40AF" },
  Final: { background: "#DCFCE7", text: "#166534" },
} as const;

type Props = {
  projectId: string;
  value?: string | null;
  version?: number;
  editable?: boolean;
  disabled?: boolean;
  onSaved?: (project: KitchenProject) => void;
  label?: string;
};

export function KitchenInterestSelect(props: Props) {
  return <ProjectInterestSelect key={props.projectId} {...props} />;
}

function ProjectInterestSelect({ projectId, value, version, editable = true, disabled = false, onSaved, label = "Interest status" }: Props) {
  const [saved, setSaved] = useState<KitchenProject | null>(null);
  const [retryStatus, setRetryStatus] = useState<KitchenInterest | null>(null);
  const submission = useKitchenSubmission();
  const attempt = useRef<{ status: KitchenInterest; base?: number; expected?: number } | null>(null);
  const latest = saved && (version == null ? saved.interest_status !== value : saved.version >= version) ? saved : null;
  const currentValue = latest ? latest.interest_status : value;
  const current = KITCHEN_INTERESTS.find(status => status === currentValue);
  const palette = current ? KITCHEN_INTEREST_COLORS[current] : { background: colors.surfaceTertiary, text: colors.onSurfaceSecondary };
  const save = (status: KitchenInterest) => {
    if (!editable || disabled || status === current || submission.isPending()) return;
    setRetryStatus(status);
    const baseVersion = latest?.version ?? version;
    if (attempt.current?.status !== status || attempt.current.base !== baseVersion) {
      attempt.current = { status, base: baseVersion, expected: baseVersion };
    }
    const request = attempt.current;
    void submission.submit({ projectId, status, baseVersion }, async key => {
      request.expected ??= (await kitchenProjectsApi.get(projectId)).version;
      return kitchenProjectsApi.command(projectId, request.expected, key, "set_interest", { status });
    }, project => {
      attempt.current = null;
      setSaved(project);
      setRetryStatus(null);
      onSaved?.(project);
    });
  };
  const refresh = () => {
    if (!retryStatus || disabled || submission.isPending()) return;
    if (!submission.stale) { save(retryStatus); return; }
    void submission.submit({ projectId, refresh: true }, () => kitchenProjectsApi.get(projectId), project => {
      attempt.current = null;
      setSaved(project);
      setRetryStatus(null);
      onSaved?.(project);
    });
  };
  const readout = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 5, minHeight: 34, borderRadius: 18, paddingHorizontal: 10, paddingVertical: 5, backgroundColor: palette.background }}>
      <Text style={[type.bodyStrong, { color: palette.text, fontSize: 13 }]}>{current ?? "Unrated"}</Text>
      {editable && !submission.busy ? <Feather name="chevron-down" size={14} color={palette.text} /> : null}
    </View>
  );
  return <View style={{ minWidth: 0, maxWidth: "100%", alignSelf: "flex-start", gap: 2 }}>
    {!editable ? readout : Platform.OS === "web" ? createElement("select", {
      "aria-label": label,
      "data-testid": `kitchen-interest-${projectId}`,
      value: current ?? "",
      disabled: disabled || submission.busy,
      onChange: (event: { target: { value: KitchenInterest } }) => save(event.target.value),
      style: { minHeight: 44, minWidth: 80, maxWidth: "100%", width: "100%", color: palette.text, backgroundColor: palette.background, border: "1px solid transparent", borderRadius: 22, padding: "0 7px", font: "inherit", fontSize: "0.8125rem", fontWeight: 600, cursor: submission.busy ? "wait" : "pointer" },
    }, <option value="" disabled hidden>Unrated</option>, KITCHEN_INTERESTS.map(status => <option value={status} key={status}>{status}</option>))
      : submission.busy || disabled ? readout : <Menu align="left" triggerLabel={`${label}, ${current ?? "Unrated"}`} triggerTestID={`kitchen-interest-${projectId}`} items={KITCHEN_INTERESTS.map(status => ({ label: status, onPress: () => save(status) }))}>{readout}</Menu>}
    {submission.busy ? <Text accessibilityLiveRegion="polite" style={type.caption}>Saving…</Text> : null}
    {submission.error ? <View style={{ gap: 3 }}>
      <Text accessibilityLiveRegion="assertive" style={[type.caption, { color: KITCHEN_INTEREST_COLORS.Hot.text }]}>{submission.error}</Text>
      <Text accessibilityRole="button" onPress={refresh} style={[type.bodyStrong, { minHeight: 44, color: colors.brand }]}>{submission.stale ? "Reload status" : "Retry status"}</Text>
    </View> : null}
  </View>;
}
