import { formatDepartmentPhone } from "@/src/utils/phone";
// Customer switcher — searchable list + inline "create new customer" form.
// Opens from the topbar's Customer field. Switching preserves every line
// item / room / discount already in the builder; only customer_id (and its
// denormalised name snapshot) changes.
import { useRouter } from "expo-router";
import Feather from "@expo/vector-icons/Feather";
import { randomUUID } from "expo-crypto";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { Text, TextInput } from "@/src/components/AppText";

import { BottomSheet } from "@/src/components/BottomSheet";
import { QuotationCustomerAddress } from "@/src/components/customer/QuotationCustomerAddress";
import type { Customer } from "../helpers/types";
import { CustomerIdentityChoice } from "@/src/components/customer/CustomerIdentityChoice";
import type { CustomerMatch } from "@/src/components/HomeCustomerSearch";
import { Button } from "@/src/components/ui";
import { colors, radius, spacing, type } from "@/src/theme/tokens";
import { color as ds } from "@/src/design/tokens";
import { api } from "@/src/api/client";

import { useAuth } from "@/src/state/auth";
import { useActionAccess } from "@/src/hooks/use-permissions";
import { useFloorAccess } from "@/src/hooks/use-floor-access";
import { hasGrantAccess } from "@/src/team-delegation";

import { useBuilder } from "../context/BuilderContext";

type GroundSource = {
  customer: { id: string; name: string; company?: string | null; phone?: string | null };
  latest_quotation?: { number?: string; project_name?: string | null } | null;
};

export function CustomerSwitcherSheet() {
  const b = useBuilder();
  const router = useRouter();
  const canManage = useActionAccess("customers", "view", true);
  const [addressFor, setAddressFor] = useState<Customer | null>(null);
  const { staff } = useAuth();
  const { floors } = useFloorAccess();
  const canCreateCustomer = useActionAccess("customers", "create", true);
  const canImportGroundCustomer = canCreateCustomer && floors.some((floor) => floor.id === "ground-floor")
    && (!staff?.custom_access || hasGrantAccess(staff.access_grants, "ground-floor", "customers", "view"));
  const [q, setQ] = useState("");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [project, setProject] = useState("");
  const [address, setAddress] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [checkingIdentity, setCheckingIdentity] = useState(false);
  const createRequest = useRef<{ details: string; key: string } | null>(null);
  const [showGroundSources, setShowGroundSources] = useState(false);
  const [groundAttempt, setGroundAttempt] = useState(0);
  const [groundResult, setGroundResult] = useState<{ generation: number; status: "loading" | "loaded" | "error"; rows: GroundSource[] } | null>(null);
  const groundOpen = Boolean(b.customerSwitcherOpen && showGroundSources && !creating && canImportGroundCustomer && b.activeFloorId && staff?.id);
  const groundContext = JSON.stringify([staff?.id, b.activeFloorId, groundOpen, groundAttempt]);
  const groundContextRef = useRef({ key: groundContext, generation: 0 });
  if (groundContextRef.current.key !== groundContext) {
    groundContextRef.current = { key: groundContext, generation: groundContextRef.current.generation + 1 };
  }
  const groundGeneration = groundContextRef.current.generation;
  const currentGroundResult = groundResult?.generation === groundGeneration ? groundResult : null;
  const groundSources = currentGroundResult?.status === "loaded" ? currentGroundResult.rows : [];
  const loadingGround = !currentGroundResult || currentGroundResult.status === "loading";
  const groundError = currentGroundResult?.status === "error";

  useEffect(() => {
    if (!groundOpen || groundContextRef.current.generation !== groundGeneration) return;
    const controller = new AbortController();
    let active = true;
    const current = () => active && !controller.signal.aborted && groundContextRef.current.generation === groundGeneration;
    setGroundResult({ generation: groundGeneration, status: "loading", rows: [] });
    api.get<GroundSource[]>("/customers/import-sources/ground-floor", { floorId: b.activeFloorId, signal: controller.signal })
      .then(rows => { if (current()) setGroundResult({ generation: groundGeneration, status: "loaded", rows }); })
      .catch(() => { if (current()) setGroundResult({ generation: groundGeneration, status: "error", rows: [] }); });
    return () => { active = false; controller.abort(); };
  }, [groundOpen, groundGeneration, b.activeFloorId]);

  const close = () => {
    if (savingRef.current) return;
    b.setCustomerSwitcherOpen(false);
    setCreating(false); setShowGroundSources(false); setAddressFor(null);
    setCheckingIdentity(false); createRequest.current = null;
    setQ(""); setName(""); setPhone(""); setProject(""); setAddress("");
  };

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term) return b.customers;
    return b.customers.filter((c) =>
      c.name?.toLowerCase().includes(term)
      || c.company?.toLowerCase().includes(term)
      || c.phone?.toLowerCase().includes(term)
      || c.email?.toLowerCase().includes(term),
    );
  }, [b.customers, q]);

  const pick = (customer: Customer) => {
    if (customer.id === b.s.customerId) close();
    else setAddressFor(customer);
  };

  const importGroundCustomer = async (id: string) => {
    if (!canImportGroundCustomer) return;
    const applied = await b.importCustomerFromGround(id);
    if (applied) close();
  };

  const save = async (source?: CustomerMatch) => {
    if (!name.trim() || !canCreateCustomer || savingRef.current) return;
    const details = JSON.stringify([staff?.id, b.activeFloorId, name.trim(), phone.trim(), address.trim()]);
    if (createRequest.current?.details !== details) createRequest.current = { details, key: randomUUID() };
    savingRef.current = true;
    setCheckingIdentity(false);
    setSaving(true);
    const id = await b.createCustomer({ name: name.trim(), phone: phone.trim(), address: address.trim(), requestKey: createRequest.current.key, source });
    savingRef.current = false;
    setSaving(false);
    if (id) {
      if (project.trim()) b.setProjectName(project.trim());
      close();
    }
  };

  if (b.customerSwitcherOpen && checkingIdentity) {
    return <CustomerIdentityChoice name={name.trim()} phone={phone.trim()} autoContinueIfNoMatches onClose={() => setCheckingIdentity(false)}
      onSelect={source => void save(source)} onSeparate={() => void save()} />;
  }

  if (b.customerSwitcherOpen && addressFor && b.activeFloorId) {
    return <QuotationCustomerAddress customer={addressFor} floorId={b.activeFloorId} onClose={() => setAddressFor(null)}
      onApply={customer => { b.setCustomer(customer.id, customer); close(); }} />;
  }

  return (
    <BottomSheet
      visible={b.customerSwitcherOpen}
      onClose={close}
      title={creating ? "New customer" : "Switch customer"}
      testID="customer-switcher-sheet"
      footer={
        creating ? (
          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Button label="Cancel" variant="secondary" onPress={() => setCreating(false)} disabled={saving} />
            <Button label={saving ? "Saving…" : "Check customer"} onPress={() => setCheckingIdentity(true)}
              disabled={!name.trim() || saving} testID="save-new-customer" />
          </View>
        ) : undefined
      }
    >
      {creating ? (
        <View style={{ gap: spacing.md }}>
          <View style={{ gap: 6 }}>
            <Text style={type.overline}>Name *</Text>
            <TextInput
              testID="new-cust-name"
              value={name}
              onChangeText={setName}
              placeholder="Customer or company name"
              style={styles.input}
              autoFocus
            />
          </View>
          <View style={{ gap: 6 }}>
            <Text style={type.overline}>Phone</Text>
            <TextInput
              testID="new-cust-phone"
              value={phone}
              onChangeText={setPhone}
              placeholder="+91 ·········"
              keyboardType="phone-pad"
              style={styles.input}
            />
          </View>
          <View style={{ gap: 6 }}>
            <Text style={type.overline}>Project</Text>
            <TextInput
              testID="new-cust-project"
              value={project}
              onChangeText={setProject}
              placeholder="Project name (optional)"
              style={styles.input}
            />
          </View>
          <View style={{ gap: 6 }}>
            <Text style={type.overline}>Address</Text>
            <TextInput
              testID="new-cust-address"
              value={address}
              onChangeText={setAddress}
              placeholder="Site / delivery address (optional)"
              style={styles.input}
              multiline
            />
          </View>
        </View>
      ) : (
        <View style={{ gap: spacing.md }}>
          <View {...(Platform.OS === "web" ? { dataSet: { fieldShell: "true" } } : {})} style={styles.searchWrap}>
            <Feather name="search" size={14} color={colors.onSurfaceMuted} />
            <TextInput
              testID="customer-switcher-search"
              value={q}
              onChangeText={setQ}
              placeholder="Search by name, company, phone…"
              placeholderTextColor={colors.onSurfaceMuted}
              style={styles.searchInput}
              autoFocus
            />
            {q ? (
              <Pressable hitSlop={8} onPress={() => setQ("")}>
                <Feather name="x" size={14} color={colors.onSurfaceMuted} />
              </Pressable>
            ) : null}
          </View>

          {canManage ? <Button label="Manage customers" variant="ghost" onPress={() => {
            close();
            router.push("/(admin)/customers" as never);
          }} /> : null}
          {canCreateCustomer ? <Pressable testID="open-create-customer" onPress={() => setCreating(true)} style={styles.createRow}>
            <View style={styles.createIcon}>
              <Feather name="plus" size={14} color={ds.brass} />
            </View>
            <Text style={styles.createLabel}>Create new customer</Text>
          </Pressable> : null}

          {canImportGroundCustomer ? <Pressable testID="open-ground-floor-customers" onPress={() => setShowGroundSources((open) => !open)} style={styles.importRow}>
            <Feather name="copy" size={14} color={ds.brass} />
            <View style={{ flex: 1 }}><Text style={styles.createLabel}>Use Ground Floor customer details</Text><Text style={type.caption}>Copies contact and latest project details, not tile products.</Text></View>
            <Feather name={showGroundSources ? "chevron-up" : "chevron-down"} size={16} color={colors.onSurfaceMuted} />
          </Pressable> : null}

          {groundOpen ? (
            <View style={styles.groundList}>
              {loadingGround ? <Text style={type.caption}>Loading Ground Floor customers…</Text> : groundError ? (
                <View style={{ gap: spacing.sm }}>
                  <Text accessibilityRole="alert" style={type.caption}>Could not load Ground Floor customers. Try again.</Text>
                  <Button testID="retry-ground-floor-customers" label="Retry" variant="secondary" onPress={() => setGroundAttempt(attempt => attempt + 1)} />
                </View>
              ) : groundSources.length === 0 ? <Text style={type.caption}>No Ground Floor customer profiles available.</Text> : groundSources.map((source) => (
                <Pressable key={source.customer.id} onPress={() => importGroundCustomer(source.customer.id)} style={styles.custRow}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={styles.custName} numberOfLines={1}>{source.customer.company || source.customer.name}</Text>
                    <Text style={type.caption} numberOfLines={1}>{[source.latest_quotation?.project_name, source.latest_quotation?.number, formatDepartmentPhone(source.customer.phone, "ground-floor")].filter(Boolean).join(" · ") || "Contact details"}</Text>
                  </View>
                  <Feather name="arrow-down-left" size={16} color={ds.brass} />
                </Pressable>
              ))}
            </View>
          ) : null}

          {filtered.length === 0 ? (
            <Text style={[type.caption, { padding: 12, textAlign: "center" }]}>No customers match “{q}”.</Text>
          ) : filtered.map((c) => {
            const active = c.id === b.s.customerId;
            return (
              <Pressable
                key={c.id}
                testID={`customer-option-${c.id}`}
                onPress={() => pick(c)}
                style={[styles.custRow, active && styles.custRowActive]}
              >
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.custName} numberOfLines={1}>{c.name}</Text>
                  <Text style={type.caption} numberOfLines={1}>
                    {[formatDepartmentPhone(c.phone, b.activeFloorId), c.email].filter(Boolean).join(" · ") || "—"}
                  </Text>
                </View>
                {active ? <Feather name="check" size={16} color={ds.brass} /> : null}
              </Pressable>
            );
          })}
        </View>
      )}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  input: {
    borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface,
    borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, fontSize: 15, color: colors.onSurface,
  },
  searchWrap: {
    flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 10,
    borderRadius: radius.md, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface,
  },
  searchInput: { flex: 1, fontSize: 14, color: colors.onSurface, padding: 0 },
  createRow: {
    flexDirection: "row", alignItems: "center", gap: 10, padding: 10,
    borderRadius: radius.md, backgroundColor: ds.brassTint,
  },
  createIcon: {
    width: 26, height: 26, borderRadius: 13, backgroundColor: colors.surface,
    alignItems: "center", justifyContent: "center",
  },
  createLabel: { fontSize: 13, fontWeight: "700", color: ds.brass },
  importRow: { flexDirection: "row", alignItems: "center", gap: 10, padding: 10, borderRadius: radius.md, borderWidth: 1, borderColor: ds.brassLine, backgroundColor: colors.surface },
  groundList: { gap: 4, padding: 6, borderRadius: radius.md, backgroundColor: colors.surfaceTertiary },
  custRow: {
    flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10, paddingHorizontal: 8,
    borderRadius: radius.sm, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },
  custRowActive: { backgroundColor: ds.brassTint },
  custName: { fontSize: 13.5, fontWeight: "600", color: colors.onSurface },
});
