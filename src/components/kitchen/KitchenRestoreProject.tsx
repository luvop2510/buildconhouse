import { useState } from "react";
import { View } from "react-native";
import { Text } from "@/src/components/AppText";
import { Sheet } from "@/src/components/ds";
import { kitchenProjectsApi, STAGE_LABELS, type KitchenProject, type KitchenStage } from "@/src/api/kitchenProjects";
import type { KitchenCRMProjectRow } from "@/src/api/kitchenCRMProjects";
import { KitchenSelect } from "./KitchenFilters";
import { KitchenButton as Button, kitchenColors as colors, kitchenType as type } from "./KitchenPrimitives";
import { ErrorNotice, useKitchenSubmission } from "./shared";

type Restorable = Pick<KitchenCRMProjectRow, "id" | "customer" | "reference" | "version" | "previous_active_stage" | "restore_stages">;

export function KitchenRestoreButton({ onPress, disabled, testID }: { onPress: () => void; disabled?: boolean; testID: string }) {
  return <Button label="Move Back to Ongoing" size="sm" style={{ backgroundColor: colors.success }} disabled={disabled} onPress={onPress} testID={testID} />;
}

export function KitchenRestoreProject({ project, onClose, onSaved }: {
  project: Restorable;
  onClose: () => void;
  onSaved: (restored: KitchenProject) => void;
}) {
  const [current, setCurrent] = useState(project);
  const [target, setTarget] = useState<KitchenStage | "">(() =>
    project.previous_active_stage && project.restore_stages?.includes(project.previous_active_stage) ? project.previous_active_stage : "");
  const submission = useKitchenSubmission();
  const stages = current.restore_stages || [];
  const select = (value: string) => {
    setTarget(stages.find(stage => stage === value) || "");
    if (!submission.stale) submission.clearFeedback();
  };
  const reload = () => {
    void submission.submit({ id: current.id, reload: true }, () => kitchenProjectsApi.get(current.id), refreshed => {
      if (refreshed.lifecycle_status !== "Lost" && refreshed.status !== "Lost") {
        onSaved(refreshed);
        return;
      }
      setCurrent(refreshed);
      if (!target || !refreshed.restore_stages?.includes(target)) setTarget("");
    });
  };
  const restore = () => {
    if (!target || !stages.includes(target)) return;
    void submission.submit({ id: current.id, version: current.version, target },
      key => kitchenProjectsApi.command(current.id, current.version, key, "restore_lost", { target_stage: target }), onSaved);
  };
  const previous = current.previous_active_stage;
  return <Sheet visible variant="modal" width={460} scroll dismissable={!submission.busy} onClose={onClose} title="Restore project" testID="kitchen-restore-modal">
    <View style={{ gap: 12 }}>
      <View>
        <Text style={type.bodyStrong}>{current.customer.name}</Text>
        <Text style={type.caption}>{current.reference || current.id}</Text>
      </View>
      <Text style={type.body}>Previous active stage · {previous ? STAGE_LABELS[previous] : "Not recorded"}</Text>
      {stages.length ? <KitchenSelect label="Stage to restore to" value={target} options={[{ value: "", label: "Select a stage" }, ...stages.map(stage => ({ value: stage, label: STAGE_LABELS[stage] }))]} onChange={select} testID="kitchen-restore-stage" />
        : <Text style={type.bodyMuted}>Your account has no eligible stage for this project.</Text>}
      <ErrorNotice error={submission.error} stale={submission.stale} onReload={reload} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
        <Button label="Cancel" variant="secondary" onPress={onClose} disabled={submission.busy} />
        <Button label="Restore Project" disabled={!target || submission.stale} loading={submission.busy} style={{ backgroundColor: colors.success }} onPress={restore} testID="kitchen-confirm-restore" />
      </View>
    </View>
  </Sheet>;
}
