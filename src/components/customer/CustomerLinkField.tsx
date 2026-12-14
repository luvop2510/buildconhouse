import { formatDepartmentPhone } from "@/src/utils/phone";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { api } from "@/src/api/client";
import { Text } from "@/src/components/AppText";
import { Button, SearchField, Sheet } from "@/src/components/ui";
import { spacing, type } from "@/src/theme/tokens";
import type { Customer } from "@/src/components/quotation/helpers/types";

const PAGE_SIZE = 20;
export function CustomerLinkField({ value, floorId, onChange }: {
  value?: string | null; floorId: string; onChange: (customer: Customer | null) => void;
}) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState("");
  const [customers, setCustomers] = useState<Customer[]>([]), [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0), [loading, setLoading] = useState(false);
  const [page, setPage] = useState(0), [hasMore, setHasMore] = useState(false);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setError(false); setLoading(true); setCustomers([]); setHasMore(false);
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ search: query.trim(), skip: String(page * PAGE_SIZE), limit: String(PAGE_SIZE + 1) });
      void api.get<Customer[]>(`/customers?${params}`, { floorId, signal: controller.signal, cacheMs: 0 })
        .then(rows => {
          if (controller.signal.aborted) return;
          setCustomers(rows.slice(0, PAGE_SIZE)); setHasMore(rows.length > PAGE_SIZE);
        })
        .catch(() => { if (!controller.signal.aborted) setError(true); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, query ? 220 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, floorId, query, page, attempt]);
  return <View style={{ gap: spacing.sm }}>
    <Button label={value ? "Change linked customer" : "Link customer profile"} variant="secondary" onPress={() => { setQuery(""); setPage(0); setOpen(true); }} />
    <Text style={type.caption}>{value ? "Linked to a customer profile for shared history." : "Link a customer profile to include this quotation in their history."}</Text>
    <Sheet visible={open} title="Link customer profile" onClose={() => setOpen(false)} scroll width={520}>
      <View style={{ padding: spacing.lg, gap: spacing.md }}>
        <SearchField value={query} onChangeText={value => { setQuery(value); setPage(0); }} placeholder="Search customer name or phone" />
        {loading ? <Text style={type.body}>Loading customers…</Text> : null}
        {error ? <Button label="Retry loading customers" onPress={() => setAttempt(current => current + 1)} /> : null}
        {!loading && !error && !customers.length ? <Text style={type.body}>No matching customer profiles.</Text> : null}
        {customers.map(row => <Button key={row.id} label={`${row.name}${row.phone ? ` · ${formatDepartmentPhone(row.phone, floorId)}` : ""}`} variant="secondary" onPress={() => { onChange(row); setOpen(false); }} />)}
        {page > 0 || hasMore ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
          {page > 0 ? <Button label="Previous customers" variant="secondary" disabled={loading} onPress={() => setPage(value => value - 1)} /> : null}
          {hasMore ? <Button label="More customers" variant="secondary" disabled={loading} onPress={() => setPage(value => value + 1)} /> : null}
        </View> : null}
        {value ? <Button label="Remove profile link" variant="ghost" onPress={() => { onChange(null); setOpen(false); }} /> : null}
      </View>
    </Sheet>
  </View>;
}
