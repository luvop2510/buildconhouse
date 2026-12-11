import { useEffect, useState } from "react";
import { View } from "react-native";
import { Text } from "@/src/components/AppText";
import { ErrorState, LoadingState } from "@/src/components/ds";
import { useBp } from "@/src/design/responsive";
import { kitchenCRMOverviewApi, useKitchenCRMRevision, type KitchenCRMHistoryEntry } from "@/src/api/kitchenCRMOverview";
import { KitchenButton, kitchenColors as colors, kitchenType as type } from "./KitchenPrimitives";
import { displayDate } from "./shared";

const clock = new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", hour: "numeric", minute: "2-digit" });

export function kitchenActivityTime(value?: string | null, dateOnly = false) {
  if (!value || dateOnly || /^\d{4}-\d{2}-\d{2}$/.test(value)) return displayDate(value);
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? displayDate(value) : `${displayDate(value)} · ${clock.format(timestamp)}`;
}

export function KitchenCRMTimeline({ entries }: { entries: KitchenCRMHistoryEntry[] }) {
  const { isPhone } = useBp();
  const [limit, setLimit] = useState(30);
  const visible = entries.slice(0, limit);
  return <View style={{ gap: 12 }} testID="kitchen-crm-timeline">
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
      <Text accessibilityRole="header" aria-level={3} style={type.titleSm}>Conversation &amp; stage history</Text>
      <Text accessibilityLabel={`${entries.length} history entries`} style={[type.captionStrong, { backgroundColor: colors.brandTint, borderRadius: 6, paddingHorizontal: 8 }]}>{entries.length}</Text>
    </View>
    {entries.length === 0 ? <Text style={type.caption}>No conversations or stage changes recorded yet.</Text> : <View role="list" aria-label="Conversation and stage entries">
      {visible.map((entry, index) => <View role="listitem" key={entry.id} style={{ flexDirection: "row", gap: 12 }}>
        <View accessible={false} style={{ width: 10, alignItems: "center" }}>
          <View style={{ position: "absolute", top: index === 0 ? 8 : 0, bottom: index === visible.length - 1 ? undefined : 0, height: index === visible.length - 1 ? 8 : undefined, width: 1, backgroundColor: colors.border }} />
          <View style={{ marginTop: 6, width: 8, height: 8, borderRadius: 4, backgroundColor: colors.brand }} />
        </View>
        <View style={{ flex: 1, minWidth: 0, paddingBottom: 15, gap: 4 }}>
          <View style={{ flexDirection: isPhone ? "column" : "row", justifyContent: "space-between", alignItems: "flex-start", gap: isPhone ? 2 : 12 }}>
            <Text style={[type.bodyStrong, { flexShrink: 1 }]}>{entry.title}</Text>
            {entry.at ? <Text style={type.caption}>{kitchenActivityTime(entry.at)}</Text> : null}
          </View>
          {entry.discussion_date ? <Text style={type.caption}>Discussion {displayDate(entry.discussion_date)}</Text> : null}
          {entry.note ? <Text style={type.bodySm}>{entry.note}</Text> : null}
          {entry.actor_name ? <Text style={type.caption}>Recorded by {entry.actor_name}</Text> : null}
        </View>
      </View>)}
    </View>}
    {entries.length > limit ? <KitchenButton label="Show earlier records" variant="secondary" onPress={() => setLimit(value => value + 30)} /> : null}
  </View>;
}

export function KitchenCRMProjectHistory({ projectId, version }: { projectId: string; version: number }) {
  const revision = useKitchenCRMRevision();
  const [entries, setEntries] = useState<KitchenCRMHistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void kitchenCRMOverviewApi.project(projectId, controller.signal)
      .then(result => { if (!controller.signal.aborted) setEntries(result.history); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause.message); });
    return () => controller.abort();
  }, [projectId, version, revision, retry]);
  if (error) return <ErrorState title="Conversation history unavailable" subtitle={error} onRetry={() => setRetry(value => value + 1)} />;
  if (!entries) return <LoadingState label="Loading conversation history…" />;
  return <KitchenCRMTimeline key={projectId} entries={entries} />;
}
