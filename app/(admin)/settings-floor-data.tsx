import { useRouter } from "expo-router";
import { useRef, useState } from "react";
import { View } from "react-native";

import { api } from "@/src/api/client";
import { Text } from "@/src/components/AppText";
import { SettingsPage } from "@/src/components/settings/SettingsPage";
import { Button, Card } from "@/src/components/ui";
import { FLOOR_DISPLAY_LABELS, floorDisplayLabel } from "@/src/constants/floors";
import { Input } from "@/src/design/forms";
import { useFloorAccess } from "@/src/hooks/use-floor-access";
import { useAuth } from "@/src/state/auth";
import { colors, spacing, type } from "@/src/theme/tokens";

type ResetReview = {
  floor_id: string;
  floor_name: string;
  confirmation_phrase: string;
  backup_id: string;
  backup_verified: boolean;
  counts: Record<string, number>;
  protected: Record<string, number>;
  completed_at?: string;
};

export default function FloorDataSettings() {
  const { staff } = useAuth();
  const router = useRouter();

  return <SettingsPage title="Reset Floor Data" subtitle="Data Management" back={() => router.back()}>
    {staff?.role === "owner" ? <FloorResetWorkspace key={staff.id} /> :
      <Text style={type.bodyMuted}>Only the Owner can reset floor data.</Text>}
  </SettingsPage>;
}

function FloorResetWorkspace() {
  const { access, selectedFloorId } = useFloorAccess();
  const [selection, setSelection] = useState("");
  const [review, setReview] = useState<ResetReview | null>(null);
  const [phrase, setPhrase] = useState("");
  const [busy, setBusy] = useState<"backup" | "reset" | null>(null);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const floors = access?.floors.filter(item => item.id in FLOOR_DISPLAY_LABELS) || [];
  const floor = selection || selectedFloorId;
  const path = `/settings/floor-reset/${floor}`;

  async function run(action: "backup" | "reset") {
    if (pending.current || !floors.some(item => item.id === floor)) return;
    if (action === "reset" && (!review?.backup_verified || phrase !== review.confirmation_phrase)) return;
    pending.current = true;
    setBusy(action);
    setError("");
    if (action === "backup") {
      setReview(null);
      setPhrase("");
    }
    try {
      const result = action === "backup"
        ? await api.post<ResetReview>(`${path}/backup`, undefined, { floorId: floor })
        : await api.post<ResetReview>(path, { backup_id: review!.backup_id, confirmation: phrase }, { floorId: floor });
      setReview(result);
      setPhrase("");
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "We couldn't complete this request.";
      setError(message);
    } finally {
      setBusy(null);
      pending.current = false;
    }
  }

  return <View style={{ gap: spacing.md }}>
    <Card style={{ gap: spacing.sm }}>
      <Text style={type.titleSm}>Reset Customer &amp; Operational Data</Text>
      <Text style={type.bodyMuted}>Choose a floor, then review the exact counts and create its private backup. The review step leaves the floor active.</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
        {floors.map(item => <Button key={item.id} label={floorDisplayLabel(item)} disabled={!!busy}
          variant={floor === item.id ? "primary" : "secondary"} onPress={() => {
            setSelection(item.id);
            setReview(null);
            setPhrase("");
            setError("");
          }} />)}
      </View>
      <Button label="Review & create backup" icon="archive" variant="secondary"
        testID="floor-reset-review" loading={busy === "backup"} disabled={!!busy || !floors.some(item => item.id === floor)}
        onPress={() => void run("backup")} />
    </Card>

    {review?.floor_id === floor && <Card style={{ gap: spacing.sm }}>
      <Text style={type.titleSm}>{review.floor_name}</Text>
      <Text style={type.bodyStrong}>{review.completed_at ? "Floor reset complete" : "Private backup verified"}</Text>
      <Text selectable style={type.caption}>Backup {review.backup_id}</Text>
      <RecordCounts title="Affected records" counts={review.counts} />
      <RecordCounts title="Financial and inventory records retained" counts={review.protected} />
      <Text style={type.bodyMuted}>Other floors, customer identities, shared files, catalogues, prices, staff, settings and referrers are preserved. Kitchen order and payment details are retained inside archived projects.</Text>
      {!review.completed_at && <>
        <Text style={type.bodyStrong}>Type {review.confirmation_phrase} to confirm.</Text>
        <Input accessibilityLabel="Reset confirmation" testID="floor-reset-confirmation" value={phrase}
          editable={!busy} autoCorrect={false} autoCapitalize="characters" onChangeText={setPhrase} />
        <Button label="Reset this floor" icon="trash-2" variant="danger" testID="floor-reset-execute"
          disabled={!!busy || phrase !== review.confirmation_phrase} loading={busy === "reset"}
          onPress={() => void run("reset")} />
      </>}
    </Card>}
    {!!error && <Text accessibilityRole="alert" style={[type.body, { color: colors.error }]}>{error}</Text>}
  </View>;
}

function RecordCounts({ title, counts }: { title: string; counts: Record<string, number> }) {
  return <View style={{ gap: 4 }}>
    <Text style={type.overline}>{title}</Text>
    {Object.entries(counts).map(([label, count]) => <View key={label}
      style={{ flexDirection: "row", justifyContent: "space-between", gap: spacing.sm }}>
      <Text style={[type.bodyMuted, { flex: 1 }]}>{label}</Text>
      <Text style={type.bodyStrong}>{count}</Text>
    </View>)}
  </View>;
}
