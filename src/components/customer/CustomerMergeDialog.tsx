import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { api } from "@/src/api/client";
import { Text } from "@/src/components/AppText";
import { Button, SearchField, Sheet } from "@/src/components/ui";
import { FLOOR_DISPLAY_LABELS } from "@/src/constants/floors";
import { colors, spacing, type } from "@/src/theme/tokens";
import { formatDepartmentPhone } from "@/src/utils/phone";

type Customer = { id: string; name: string; phone?: string | null; address?: string | null; floor_id?: string };
type RecordSummary = { count: number; examples: { id?: string; reference?: string; status?: string }[] };
type Profile = Customer & {
  associated_floors: string[]; city?: string; property_name?: string; referrer_name?: string;
  referrer_company?: string; portal_enabled?: boolean; records: Record<string, RecordSummary>;
};
type Preview = {
  keep_id: string; duplicate_id: string; profiles: Profile[]; confirmation: string;
  adopted_fields: Record<string, string>;
};
const labels: Record<string, string> = {
  quotations: "Quotations", furniture_quotations: "Furniture quotations", customer_orders: "Orders",
  kitchen_projects: "Kitchen projects", purchase_orders: "Purchases", followups: "Follow-ups",
  activity_events: "Activity entries", referrer_name: "Architect / interior", referrer_company: "Referral company",
  property_name: "Property / site", quotation_shares: "Shared quotations", godown_stock: "Godown stock",
};

function label(field: string) {
  return labels[field] || field.charAt(0).toUpperCase() + field.slice(1).replaceAll("_", " ");
}

export function CustomerMergeDialog({ customer, floorId, onClose, onMerged }: {
  customer: Customer; floorId: string; onClose: () => void; onMerged: (retained: string) => void;
}) {
  const [search, setSearch] = useState("");
  const [matches, setMatches] = useState<Customer[]>([]);
  const [other, setOther] = useState<Customer | null>(null);
  const [keepOther, setKeepOther] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const mutation = useRef(false);
  const retained = keepOther ? other : customer;
  const duplicate = keepOther ? customer : other;
  const retainedId = retained?.id;
  const duplicateId = duplicate?.id;

  useEffect(() => {
    setMatches([]);
    if (other || search.trim().length < 2) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    const timer = setTimeout(() => {
      void api.get<Customer[]>(`/customers?search=${encodeURIComponent(search.trim())}&limit=20`, { floorId, signal: controller.signal, cacheMs: 0 })
        .then(rows => { if (!controller.signal.aborted) setMatches(rows.filter(row => row.id !== customer.id)); })
        .catch(() => { if (!controller.signal.aborted) setError("Customer search could not load. Try again."); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [search, other, floorId, customer.id, retry]);

  useEffect(() => {
    setPreview(null);
    if (!retainedId || !duplicateId) return;
    const controller = new AbortController();
    setError("");
    setUncertain(false);
    setLoading(true);
    void api.get<Preview>(`/customers/${encodeURIComponent(retainedId)}/merge-preview?duplicate_id=${encodeURIComponent(duplicateId)}`, { floorId, signal: controller.signal, cacheMs: 0 })
      .then(value => { if (!controller.signal.aborted) setPreview(value); })
      .catch(e => { if (!controller.signal.aborted) setError(e?.detail || "The merge preview could not load."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [retainedId, duplicateId, floorId, retry]);

  const merge = async () => {
    if (mutation.current || !preview || preview.keep_id !== retained?.id || preview.duplicate_id !== duplicate?.id) return;
    mutation.current = true;
    setSaving(true);
    setError("");
    try {
      const result = await api.post<{ ok: boolean; retained_id: string }>(`/customers/${encodeURIComponent(preview.keep_id)}/merge`, {
        duplicate_id: preview.duplicate_id, confirmation: preview.confirmation,
      }, { floorId });
      if (!result.ok || result.retained_id !== preview.keep_id) {
        setUncertain(true);
        setError("The result could not be confirmed. Retry the same confirmed merge.");
      } else {
        onMerged(result.retained_id);
      }
    } catch (e: any) {
      const unknown = !e?.status || e.status === 408 || e.status >= 500;
      setUncertain(unknown);
      if (!unknown && e?.payload?.code !== "mutation_admission_busy") setPreview(null);
      setError(unknown ? "The result could not be confirmed. Retry the same confirmed merge." :
        e?.detail || "The merge could not be completed.");
    } finally {
      mutation.current = false;
      setSaving(false);
    }
  };

  return <Sheet visible title="Merge duplicate customers" subtitle={customer.name} onClose={() => { if (!saving) onClose(); }} scroll width={620}>
    <View style={{ padding: spacing.lg, gap: spacing.md }}>
      {other ? <>
        <Text style={type.body}>Choose the customer profile to keep.</Text>
        {[customer, other].map(item => <Button key={item.id} disabled={saving || uncertain}
          label={item.id === retained?.id ? `Keeping ${item.name}` : `Keep ${item.name}`}
          variant={item.id === retained?.id ? "primary" : "secondary"}
          onPress={() => setKeepOther(item.id === other.id)} />)}
        {preview?.profiles.map(profile => <View key={profile.id} style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: spacing.md, gap: spacing.xs }}>
          <Text style={type.bodyStrong}>{profile.name} · {profile.id === preview.keep_id ? "Keep" : "Merge into retained profile"}</Text>
          <Text style={type.caption}>Customer ID {profile.id}</Text>
          <Text style={type.body}>{[
            formatDepartmentPhone(profile.phone, floorId), profile.address, profile.city, profile.property_name,
            profile.referrer_name, profile.referrer_company,
          ].filter(Boolean).join("\n") || "No contact or site details saved."}</Text>
          <Text style={type.caption}>{profile.associated_floors.map(floor => FLOOR_DISPLAY_LABELS[floor] || floor).join(" · ")}</Text>
          {Object.entries(profile.records).map(([kind, records]) => <View key={kind}>
            <Text style={type.body}>{label(kind)} · {records.count}</Text>
            {records.examples.some(record => record.reference) ? <Text style={type.caption}>{records.examples.map(record => record.reference).filter(Boolean).join(" · ")}</Text> : null}
          </View>)}
          {!Object.keys(profile.records).length ? <Text style={type.caption}>No linked records.</Text> : null}
          {profile.portal_enabled ? <Text style={type.body}>Customer portal enabled.</Text> : null}
        </View>)}
        {preview ? <>
          {Object.entries(preview.adopted_fields).map(([key, value]) => <Text key={key} style={type.body}>{label(key)} to copy · {value}</Text>)}
          <Text style={type.body}>Linked records will appear under the retained profile. The duplicate profile will be archived. The retained customer’s portal access applies after the merge.</Text>
          <Button label={uncertain ? "Retry confirmed merge" : "Confirm customer merge"} variant="danger" loading={saving}
            disabled={loading || saving} onPress={() => void merge()} testID="confirm-customer-merge" />
        </> : null}
        <Button label="Choose another profile" variant="ghost" disabled={saving || uncertain} onPress={() => { setOther(null); setKeepOther(false); }} />
      </> : <>
        <Text style={type.body}>Find the other profile on this department and verify that it belongs to the same customer.</Text>
        <SearchField value={search} onChangeText={value => { setSearch(value); setLoading(value.trim().length >= 2); setError(""); }} placeholder="Search customer by name or phone" />
        {!loading && !error && search.trim().length >= 2 && !matches.length ? <Text style={type.caption}>No matching profiles on this department.</Text> : null}
        {matches.map(match => <Button key={match.id} label={[match.name, formatDepartmentPhone(match.phone, floorId), match.address].filter(Boolean).join(" · ")}
          variant="secondary" onPress={() => setOther(match)} testID={`merge-customer-option-${match.id}`} />)}
      </>}
      {loading ? <Text accessibilityLiveRegion="polite" style={type.caption}>{other ? "Reviewing both profiles…" : "Finding customers…"}</Text> : null}
      {error ? <Text accessibilityRole="alert" style={[type.body, { color: colors.error }]}>{error}</Text> : null}
      {error && !preview ? <Button label="Retry" onPress={() => setRetry(value => value + 1)} variant="secondary" /> : null}
    </View>
  </Sheet>;
}
