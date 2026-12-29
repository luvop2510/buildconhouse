import { useEffect, useRef, useState } from "react";
import { Switch, View } from "react-native";

import { validPhone } from "@/src/utils/phone";
import { api } from "@/src/api/client";
import { Text } from "@/src/components/AppText";
import { Alert, Button, PillTabs, Sheet, TextField } from "@/src/components/ui";
import { spacing, type } from "@/src/theme/tokens";
import type { ReferenceContact, ReferenceKind } from "./ReferencesModel";

export function ReferencesEditor({ item, initialKind, floorId, onSaved, onClose, showSharing = true }: {
  item: ReferenceContact | null; initialKind: ReferenceKind; floorId?: string;
  onSaved: (contact: ReferenceContact) => void; onClose: () => void;
  showSharing?: boolean;
}) {
  const [draft, setDraft] = useState({ name: item?.name || "", company: item?.company || "", phone: item?.phone || "", email: item?.email || "", address: item?.address || "" });
  const [kind, setKind] = useState<ReferenceKind>(item?.type || initialKind);
  const [shared, setShared] = useState(item?.shared_across_floors ?? true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);
  const alive = useRef(true);
  const phone = draft.phone.trim();
  const canSave = Boolean(draft.name.trim()) && (!phone || phone === item?.phone?.trim() || validPhone(phone));
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const save = async () => {
    if (pending.current || !canSave) return;
    pending.current = true; setSaving(true); setError(null);
    const contact: Partial<Pick<ReferenceContact, "phone" | "company" | "email" | "address">> = {};
    for (const field of ["phone", "company", "email", "address"] as const) {
      const value = draft[field].trim();
      if (value !== (item?.[field]?.trim() || "")) contact[field] = value || null;
    }
    const body = { name: draft.name.trim(), type: kind, ...contact };
    try {
      const saved = item
        ? await api.put<ReferenceContact>(`/referrers/${item.id}`, { ...body, shared_across_floors: shared, updated_at: item.updated_at }, { floorId })
        : await api.post<ReferenceContact>("/referrers", body, { floorId });
      if (alive.current) onSaved(saved);
    } catch (cause: unknown) {
      const detail = (cause as { detail?: unknown })?.detail;
      if (alive.current) setError(typeof detail === "string" ? detail : "Could not save the reference. Your entries have been kept.");
    } finally { pending.current = false; if (alive.current) setSaving(false); }
  };
  return <Sheet visible onClose={onClose} dismissable={!saving} scroll title={item ? "Edit details" : "Add reference"} testID="reference-editor">
    <View style={{ gap: spacing.s16 }}>
      {error ? <Alert tone="error" title={error} /> : null}
      {item ? <Text style={type.body}>{kind === "architect" ? "Architect" : "Interior designer"}</Text> : <PillTabs
        value={kind} onChange={value => { if (!saving) setKind(value); }} testID="reference-kind"
        options={[{ value: "interior_designer", label: "Interior designer" }, { value: "architect", label: "Architect" }]}
      />}
      {([ ["name", "Name (required)"], ["company", "Firm / studio name (optional)"], ["phone", "Mobile number (optional)"], ["email", "Email (optional)"], ["address", "Address (optional)"] ] as const).map(([key, label]) => <TextField
        key={key} label={label} value={draft[key]} onChangeText={value => setDraft(current => ({ ...current, [key]: value }))}
        editable={!saving} maxLength={key === "address" ? 1000 : key === "company" ? 250 : key === "phone" ? 40 : 200}
        keyboardType={key === "phone" ? "phone-pad" : key === "email" ? "email-address" : "default"} phoneFloorId={floorId}
        autoCapitalize={key === "email" ? "none" : "sentences"} testID={`reference-${key}`}
      />)}
      {showSharing ? <>
        <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.s12 }}><Text style={[type.body, { flex: 1 }]}>Available across all floors</Text><Switch accessibilityLabel="Available across all floors" value={shared} disabled={saving || !item} onValueChange={setShared} /></View>
        <Text style={type.caption}>{item ? "Sharing changes apply only when you save." : "New references are shared across floors."}</Text>
      </> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.s8 }}>
        <Button label="Save reference" loading={saving} disabled={saving || !canSave} onPress={() => void save()} />
        <Button label="Cancel" variant="secondary" disabled={saving} onPress={onClose} />
      </View>
    </View>
  </Sheet>;
}
