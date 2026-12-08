import { createElement, useEffect, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { Alert } from "@/src/components/ds";
import { Text } from "@/src/components/AppText";
import { kitchenRemindersApi, type KitchenReminder, type KitchenReminderMember } from "@/src/api/kitchenReminders";
import { KitchenDateField, KitchenSelect } from "./KitchenFilters";
import { KitchenButton as Button, KitchenTextField as TextField, kitchenColors as colors, kitchenType as type } from "./KitchenPrimitives";
import { useKitchenSubmission } from "./shared";

function DueFields({ date, time, setDate, setTime, disabled }: {
  date: string; time: string; setDate: (date: string) => void; setTime: (time: string) => void; disabled: boolean;
}) {
  const changeDate = (value: string) => { setDate(value); if (!value) setTime(""); };
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
    <View style={{ flexGrow: 1, flexBasis: 200, minWidth: 0 }}>
      <KitchenDateField label="Next follow-up date" value={date} onChange={changeDate} disabled={disabled}
        defaultToToday={false} testID="kitchen-reminder-date" />
    </View>
    <View style={{ flexGrow: 1, flexBasis: 150, minWidth: 0, gap: 8 }}>
      {Platform.OS === "web" ? <>{createElement("label", { htmlFor: "kitchen-reminder-time", style: { ...type.label, lineHeight: "20px" } }, "Time (IST, optional)")}
        {createElement("input", {
          id: "kitchen-reminder-time", type: "time", value: time, disabled: !date || disabled,
          onChange: (event: { target: { value: string } }) => setTime(event.target.value),
          style: { boxSizing: "border-box", width: "100%", minHeight: 44, border: `1px solid ${colors.controlBorder}`, borderRadius: 8,
            padding: "0 10px", color: colors.onSurface, backgroundColor: colors.surfaceSecondary, font: "inherit" },
        })}</> : <TextField label="Time (IST, optional)" editable={Boolean(date) && !disabled} value={time} onChangeText={setTime} placeholder="HH:mm" maxLength={5} />}
    </View>
  </View>;
}

export function KitchenReminderForm({ projectId, onSaved, onCancel }: {
  projectId: string; onSaved: () => void; onCancel: () => void;
}) {
  const [notes, setNotes] = useState("");
  const [action, setAction] = useState("");
  const [assignee, setAssignee] = useState("");
  const [completed, setCompleted] = useState(false);
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [members, setMembers] = useState<KitchenReminderMember[]>([]);
  const [memberError, setMemberError] = useState("");
  const [memberRetry, setMemberRetry] = useState(0);
  const submission = useKitchenSubmission();
  useEffect(() => {
    const controller = new AbortController();
    setMemberError("");
    void kitchenRemindersApi.members(projectId, controller.signal).then(result => {
      if (!controller.signal.aborted) setMembers(result.rows);
    }, error => {
      if (!controller.signal.aborted) setMemberError(error instanceof Error ? error.message : "Try loading the team again.");
    });
    return () => controller.abort();
  }, [projectId, memberRetry]);
  const payload = { notes, next_action: action, assigned_to: assignee, due_date: date || null, due_time: time || null, completed };
  const save = () => void submission.submit({ projectId, ...payload }, key =>
    kitchenRemindersApi.create(projectId, { ...payload, idempotency_key: key }), onSaved);
  return <View style={{ gap: 14 }} testID="kitchen-reminder-form">
    <Text accessibilityRole="header" style={type.titleMd}>Add follow-up</Text>
    <TextField multiline label="Discussion note" value={notes} onChangeText={setNotes} editable={!submission.busy} maxLength={10000}
      testID="kitchen-reminder-notes" />
    <TextField label="Next action" value={action} onChangeText={setAction} editable={!submission.busy} maxLength={2000}
      testID="kitchen-reminder-action" />
    <DueFields date={date} time={time} setDate={setDate} setTime={setTime} disabled={submission.busy} />
    {memberError ? <Alert tone="error" title="Team members unavailable" description={memberError}
      action={<Button label="Retry team members" variant="secondary" onPress={() => setMemberRetry(value => value + 1)} />} /> : null}
    <KitchenSelect label="Assigned employee" value={assignee} onChange={value => { if (!submission.isPending()) setAssignee(value); }}
      options={[{ value: "", label: "Select a team member" }, ...members.map(member => ({ value: member.id, label: member.name }))]} />
    <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: completed, disabled: submission.busy }}
      aria-checked={completed} accessibilityLabel="Already completed" disabled={submission.busy}
      onPress={() => setCompleted(value => !value)} style={{ minHeight: 44, alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 8 }}>
      <View accessible={false} style={{ width: 22, height: 22, borderRadius: 5, borderWidth: 1,
        borderColor: completed ? colors.brand : colors.controlBorder, backgroundColor: completed ? colors.brand : colors.surfaceSecondary,
        alignItems: "center", justifyContent: "center" }}>
        {completed ? <Text style={{ color: colors.onBrand, fontSize: 15 }}>✓</Text> : null}
      </View>
      <Text style={type.bodySm}>Already completed</Text>
    </Pressable>
    {submission.error ? <Alert tone="error" title="Follow-up could not be confirmed" description={submission.error} /> : null}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <Button label="Cancel" variant="secondary" onPress={onCancel} disabled={submission.busy} />
      <Button label="Save follow-up" onPress={save} loading={submission.busy} disabled={!action.trim() || !assignee}
        testID="kitchen-reminder-save" />
    </View>
  </View>;
}

export function KitchenPostponeForm({ reminder, onSaved, onCancel }: {
  reminder: KitchenReminder; onSaved: () => void; onCancel: () => void;
}) {
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [reason, setReason] = useState("");
  const submission = useKitchenSubmission();
  const payload = { reason, due_date: date || null, due_time: time || null, expected_due_at: reminder.due_at };
  const save = () => void submission.submit({ reminderId: reminder.id, ...payload }, key =>
    kitchenRemindersApi.postpone(reminder.project_id, reminder.id, { ...payload, idempotency_key: key }), onSaved);
  return <View style={{ gap: 12 }} testID="kitchen-reminder-postpone-form">
    <Text accessibilityRole="header" style={type.titleSm}>Reschedule follow-up</Text>
    <DueFields date={date} time={time} setDate={setDate} setTime={setTime} disabled={submission.busy} />
    <TextField label="Reason for postponement" value={reason} onChangeText={setReason}
      editable={!submission.busy} maxLength={2000} testID="kitchen-reminder-postpone-reason" />
    {submission.error ? <Alert tone="error" title="Reschedule could not be confirmed" description={submission.error} /> : null}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <Button label="Cancel" variant="secondary" onPress={onCancel} disabled={submission.busy} />
      <Button label="Reschedule" onPress={save} loading={submission.busy} disabled={!reason.trim() || !date} />
    </View>
  </View>;
}
