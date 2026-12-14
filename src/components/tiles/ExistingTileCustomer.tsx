import { useEffect, useRef, useState } from "react";
import { useRouter } from "expo-router";
import { ScrollView, View } from "react-native";
import { BottomSheet } from "@/src/components/BottomSheet";
import { Button, TextField } from "@/src/components/ds";
import { Text } from "@/src/components/AppText";
import { api } from "@/src/api/client";
import { QuotationCustomerAddress } from "@/src/components/customer/QuotationCustomerAddress";
import { useActionAccess } from "@/src/hooks/use-permissions";
import type { Customer } from "@/src/components/quotation/helpers/types";
import { type } from "@/src/theme/tokens";
import { KITCHEN_FLOOR_ID } from "@/src/constants/floors";
import { formatDepartmentPhone } from "@/src/utils/phone";

type Source = { source_kind: "customer" | "walkin" | "followup"; source_id: string; name: string; phone: string; address?: string; floor_id: string };
export type TileCustomerSourceDetails = {
  phone?: string | null;
  address?: string | null;
  referrer_name?: string | null;
  reference_source?: string | null;
  chosenAddress?: string;
};

export function ExistingTileCustomer({ onPick, onLookupActive }: {
  onPick: (customer: Customer, source?: TileCustomerSourceDetails) => void;
  onLookupActive: (active: boolean, owner: object) => void;
}) {
  const router = useRouter();
  const canManage = useActionAccess("customers", "view", true);
  const [addressFor, setAddressFor] = useState<{ customer: Customer; source?: TileCustomerSourceDetails } | null>(null);
  const [open, setOpen] = useState(false), [search, setSearch] = useState("");
  const [rows, setRows] = useState<Source[]>([]), [more, setMore] = useState(false), [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const owner = useRef({}).current, generation = useRef(0), selecting = useRef(false);
  const lookupActive = open || Boolean(addressFor);
  useEffect(() => { onLookupActive(lookupActive, owner); return () => onLookupActive(false, owner); }, [lookupActive, owner, onLookupActive]);
  useEffect(() => {
    const current = ++generation.current;
    if (!open) return;
    const controller = new AbortController(); setBusy(true); setError(""); setRows([]);
    const timer = setTimeout(() => {
      void api.get<{items: Source[]; has_more: boolean}>(`/quotations/customer-sources?search=${encodeURIComponent(search)}&skip=${offset}&limit=20`, { floorId: "ground-floor", signal: controller.signal, cacheMs: 0 })
        .then(result => { if (generation.current === current) { setRows(result.items); setMore(result.has_more); } })
        .catch(e => { if (!controller.signal.aborted && generation.current === current) setError(e?.detail || "Could not find existing people. Try again."); })
        .finally(() => { if (generation.current === current) setBusy(false); });
    }, 200);
    const invalidate = () => { generation.current++; };
    return () => { controller.abort(); clearTimeout(timer); invalidate(); };
  }, [open, search, offset, attempt]);
  const choose = async (source: Source) => {
    if (selecting.current) return;
    selecting.current = true; const current = generation.current; setBusy(true); setError("");
    try {
      const result = await api.post<{ customer: Customer; source?: TileCustomerSourceDetails }>("/quotations/customer-sources/reuse", { source_kind: source.source_kind, source_id: source.source_id }, { floorId: "ground-floor" });
      if (generation.current === current) { setAddressFor(result); setOpen(false); }
    } catch (e: any) { if (generation.current === current) setError(e?.detail || "Could not use this person. Try again."); }
    finally { selecting.current = false; if (generation.current === current) setBusy(false); }
  };
  if (addressFor) return <QuotationCustomerAddress customer={addressFor.customer} floorId="ground-floor" suggestedAddress={addressFor.source?.address}
    onClose={() => { setAddressFor(null); setOpen(true); }}
    onApply={profile => {
      onPick(profile, { ...addressFor.source, chosenAddress: profile.address || "" });
      setAddressFor(null);
    }} />;
  return <>
    <Button label="Existing customer" variant="secondary" size="sm" testID="tiles-existing-customer" onPress={() => { setOffset(0); setOpen(true); }} />
    <BottomSheet visible={open} onClose={() => { if (!selecting.current) setOpen(false); }} title="Existing customer">
      <View style={{ gap: 12 }}>
        {canManage ? <Button label="Manage customers" variant="ghost" onPress={() => {
          setOpen(false);
          router.push("/(admin)/customers" as never);
        }} /> : null}
        <Text style={type.bodyMuted}>Choose from customers, walk-ins and follow-ups on your permitted floors.</Text>
        <TextField label="Search name or phone" value={search} onChangeText={value => { setOffset(0); setSearch(value); }} testID="tiles-existing-search" editable={!selecting.current} />
        {error ? <Text accessibilityRole="alert" style={type.body}>{error}</Text> : null}
        {error ? <Button label="Retry" onPress={() => setAttempt(n => n + 1)} /> : null}
        <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 360 }}>
          {rows.map(row => <View key={`${row.source_kind}:${row.source_id}`} style={{ gap: 4, paddingVertical: 8 }}>
            <Text style={type.bodyStrong}>{row.name}</Text><Text style={type.caption}>{[row.floor_id === KITCHEN_FLOOR_ID ? row.phone : formatDepartmentPhone(row.phone, row.floor_id), row.address, row.floor_id, row.source_kind].filter(Boolean).join(" · ")}</Text>
            <Button label={`Use ${row.name}`} disabled={busy} onPress={() => void choose(row)} testID={`tiles-existing-${row.source_kind}-${row.source_id}`} />
          </View>)}
        </ScrollView>
        {!busy && !rows.length && !error ? <Text style={type.bodyMuted}>No matching people.</Text> : null}
        <View style={{ flexDirection: "row", gap: 8 }}>
          {offset > 0 ? <Button label="Previous" disabled={busy} onPress={() => setOffset(n => Math.max(0, n - 20))} /> : null}
          {more ? <Button label="Next" disabled={busy} onPress={() => setOffset(n => n + 20)} /> : null}
        </View>
      </View>
    </BottomSheet>
  </>;
}
