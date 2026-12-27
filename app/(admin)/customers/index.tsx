import { formatDepartmentPhone } from "@/src/utils/phone";
// Customers list — DS-aligned rebuild.
import Feather from "@expo/vector-icons/Feather";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "@/src/components/AppText";
import { SafeAreaView } from "react-native-safe-area-context";

import { api } from "@/src/api/client";
import { useBp } from "@/src/design/responsive";
import {
  Avatar, Badge, Button, Chip, EmptyState, IconButton, PageHeader,
  SearchField, Skeleton,
} from "@/src/components/ds";
import { colors, icon as iconSize, radius, spacing, type } from "@/src/theme/tokens";
import { useAuth } from "@/src/state/auth";
import { useCustomerDeleteAccess } from "@/src/hooks/use-customer-delete-access";
import { CustomerDataDeletionDialog } from "@/src/components/customer/CustomerDataDeletionDialog";
import { toast } from "@/src/components/Toast";
import { ErrorState } from "@/src/components/ui";
import { useFloorAccess } from "@/src/hooks/use-floor-access";
import { KITCHEN_FLOOR_ID } from "@/src/constants/floors";
import { downloadSectionExcel } from "@/src/utils/sectionExcel";

type Customer = {
  id: string;
  name: string;
  company?: string | null;
  email: string;
  city?: string | null;
  purchase_completion_status?: "active" | "completed";
  phone?: string | null;
};

const CUSTOMER_RENDER_BATCH = 40;

export default function Customers() {
  const router = useRouter();
  const { view } = useLocalSearchParams<{ view?: string }>();
  const completed = view === "completed";
  const { isDesktop, isPhone, gutter } = useBp();
  const { staff } = useAuth();
  const canDeleteCustomers = useCustomerDeleteAccess();
  const { selectedFloorId } = useFloorAccess();
  const isTileDeliveryLookup = staff?.access_profile === "ground_tile_quotations_followups";

  const [items, setItems] = useState<Customer[] | null>(null);
  const [q, setQ] = useState("");
  const [visibleCount, setVisibleCount] = useState(CUSTOMER_RENDER_BATCH);
  const [deleteTarget, setDeleteTarget] = useState<Customer | null>(null);
  const [loadError, setLoadError] = useState(false);
  const requestId = useRef(0);

  const load = useCallback(() => {
    if (!selectedFloorId) return;
    const id = ++requestId.current;
    setVisibleCount(CUSTOMER_RENDER_BATCH);
    setItems(null);
    setLoadError(false);
    api.get<Customer[]>(`/customers?confirmed_only=true&completion=${completed ? "completed" : "active"}`).then(
      (result) => { if (id === requestId.current) setItems(result); },
      () => { if (id === requestId.current) setLoadError(true); },
    );
  }, [selectedFloorId, completed]);
  useFocusEffect(useCallback(() => { load(); return () => { requestId.current += 1; }; }, [load]));

  const needle = q.trim().toLowerCase();
  // Format each phone and normalize each search key once per list, not per keystroke.
  const searchKeys = useMemo(() => items?.map(c =>
    [c.name, c.company, c.email, c.phone, formatDepartmentPhone(c.phone, selectedFloorId), c.city]
      .filter(Boolean).join(" ").toLowerCase()
  ), [items, selectedFloorId]);
  const filtered = useMemo(() => {
    if (!items || !searchKeys) return [];
    return needle ? items.filter((_, index) => searchKeys[index].includes(needle)) : items;
  }, [items, needle, searchKeys]);

  const changeSearch = (value: string) => {
    setQ(value);
    setVisibleCount(CUSTOMER_RENDER_BATCH);
  };
  const visibleCustomers = filtered.slice(0, visibleCount);
  const exportCustomers = async () => {
    try {
      await downloadSectionExcel({ resource: "customers",
        page: "Customers",
        section: completed ? "100% completed customers" : "Active customer accounts",
        rows: [
          ["Name", "Status", "Email", "Phone"],
          ...filtered.map(customer => [customer.name, completed ? "100% completed" : "Active", customer.email, formatDepartmentPhone(customer.phone, selectedFloorId)]),
        ],
        filename: `customers-${completed ? "completed" : "active"}.xlsx`,
        floorId: selectedFloorId,
      });
    } catch (error: any) { toast.error(error?.message || "Could not export customers"); }
  };
  const pageHeader = <PageHeader
    title={isTileDeliveryLookup ? "Customer delivery lookup" : completed ? "100% Customers" : "Customers"}
    subtitle={loadError ? "Customer data is unavailable" : items ? (isTileDeliveryLookup ? "Choose a customer to view their Ground Floor tile order and dispatch status." : `${needle ? filtered.length + " of " : ""}${items.length} ${completed ? "completed" : "active"} customers`) : "Loading customers…"}
    overline={isTileDeliveryLookup ? "GROUND FLOOR · READ ONLY" : undefined}
    actions={!isTileDeliveryLookup ? <>
      <Button icon="plus" label={isPhone ? "Add" : "Add Customer"} variant="primary" size="md"
      onPress={() => router.push("/(admin)/customers/new" as any)} />
      <Button icon="download" label="Export Excel" variant="secondary" size="md"
        testID="customers-export-excel"
        disabled={!filtered.length} onPress={() => void exportCustomers()} />
    </> : undefined}
    embedded={isPhone}
  />;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface }} edges={isPhone ? [] : ["top"]}>
      {!isPhone ? pageHeader : null}
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.content, { paddingHorizontal: gutter }, isPhone && styles.contentPhone]}>
        {isPhone ? pageHeader : null}
        <View style={{ gap: spacing.sm }}>
          <SearchField
            value={q}
            onChangeText={changeSearch}
            onClear={() => changeSearch("")}
            placeholder="Search customers…"
            testID="customers-search"
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
            <Chip label="Active" active={!completed} testID="customers-active-tab" onPress={() => completed && router.push("/(admin)/customers" as any)} />
            <Chip label="Completed" active={completed} testID="customers-completed-tab" onPress={() => !completed && router.push("/(admin)/customers?view=completed" as any)} />
          </View>
        </View>

        {/* List */}
        {loadError ? <ErrorState title="Couldn't load customers" subtitle="Check your connection and try again." onRetry={load} /> : !items ? (
          <View style={{ gap: spacing.sm }}>
            {Array.from({ length: 5 }).map((_, i) => (
              <View key={i} style={[styles.card, { flexDirection: "row", gap: spacing.md, alignItems: "center" }]}>
                <Skeleton w={44} h={44} radius={22} />
                <View style={{ flex: 1, gap: 6 }}>
                  <Skeleton w="60%" h={14} />
                  <Skeleton w="40%" h={12} />
                </View>
                <Skeleton w={60} h={20} radius={radius.pill} />
              </View>
            ))}
          </View>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon="users"
            title={items.length ? "No customers match" : "No customers yet"}
            subtitle={items.length ? "Try clearing the search or filter to see more." : "Customer accounts for this floor will appear here."}
            action={
              <Button
                label="Clear filters"
                variant="secondary"
                size="sm"
                icon="x"
                onPress={() => { changeSearch(""); }}
              />
            }
          />
        ) : (
          <View style={{ gap: spacing.sm }}>
            {visibleCustomers.map((c) => (
              <CustomerRow key={c.id} customer={c} isDesktop={isDesktop} isPhone={isPhone} isTileDeliveryLookup={isTileDeliveryLookup}
                selectedFloorId={selectedFloorId} canDeleteCustomers={canDeleteCustomers} onDelete={setDeleteTarget} />
            ))}
            {visibleCustomers.length < filtered.length ? (
              <Button
                label={`Show more (${filtered.length - visibleCustomers.length} remaining)`}
                variant="secondary"
                size="md"
                onPress={() => setVisibleCount((count) => count + CUSTOMER_RENDER_BATCH)}
                testID="customers-show-more"
              />
            ) : null}
          </View>
        )}
      </ScrollView>
      <CustomerDataDeletionDialog customer={deleteTarget} onClose={() => setDeleteTarget(null)} onDeleted={(id) => {
        setItems(current => (current || []).filter(item => item.id !== id)); setDeleteTarget(null); load();
      }} />
    </SafeAreaView>
  );
}

const CustomerRow = memo(function CustomerRow({
  customer: c, isDesktop, isPhone, isTileDeliveryLookup, selectedFloorId, canDeleteCustomers, onDelete,
}: {
  customer: Customer;
  isDesktop: boolean;
  isPhone: boolean;
  isTileDeliveryLookup: boolean;
  selectedFloorId?: string | null;
  canDeleteCustomers: boolean;
  onDelete: (customer: Customer) => void;
}) {
  const router = useRouter();
  const phone = selectedFloorId !== KITCHEN_FLOOR_ID && c.phone ? formatDepartmentPhone(c.phone, selectedFloorId) : "";

  return (
    <Pressable
      testID={`customer-${c.id}`}
      onPress={() => router.push((
        isTileDeliveryLookup
          ? `/(admin)/tiles/orders?tab=customer&customer_id=${encodeURIComponent(c.id)}`
          : `/(admin)/customers/${c.id}`
      ) as any)}
      style={({ pressed, hovered }: any) => [
        styles.card,
        isPhone && styles.cardMobile,
        {
          backgroundColor: pressed ? colors.surfaceTertiary
            : hovered ? colors.surfaceSubtle
            : colors.surfaceSecondary,
          borderColor: hovered ? colors.borderStrong : colors.border,
        },
      ]}
    >
      <View style={[styles.customerMain, isPhone && styles.customerMainMobile]}>
        <Avatar name={c.name} size={44} tone="brand" />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text numberOfLines={isDesktop ? 1 : 2} style={type.titleSm}>{c.name}</Text>
          {phone || c.city ? <Text style={type.caption}>{[phone, c.city].filter(Boolean).join(" · ")}</Text> : null}
          {c.email ? <Text style={type.caption} numberOfLines={isDesktop ? 1 : 2}>{c.email}</Text> : null}
        </View>
        {isPhone ? <Feather name="chevron-right" size={iconSize.md} color={colors.onSurfaceMuted} /> : null}
      </View>
      {!isTileDeliveryLookup || c.purchase_completion_status === "completed" ? <View style={[{ alignItems: "flex-end", gap: spacing.sm, flexShrink: 0 }, isPhone && styles.customerActionsMobile]}>
        {c.purchase_completion_status === "completed" ? <Badge label="100% completed" tone="success" size="sm" /> : null}
        {!isTileDeliveryLookup ? <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm, marginLeft: "auto" }}>
          <IconButton
            icon="edit-2"
            onPress={() => router.push(`/(admin)/customers/${c.id}/edit` as any)}
            size={isDesktop ? 30 : 44}
            accessibilityLabel={`Edit ${c.name}`}
            testID={`edit-customer-${c.id}`}
          />
          {canDeleteCustomers ? (
            <IconButton
              icon="trash-2"
              onPress={() => onDelete(c)}
              size={isDesktop ? 30 : 44}
              tone="danger"
              accessibilityLabel={`Delete ${c.name}`}
              testID={`delete-customer-${c.id}`}
            />
          ) : null}
          {!isPhone ? <Feather name="chevron-right" size={iconSize.md} color={colors.onSurfaceMuted} /> : null}
        </View> : null}
      </View> : null}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  content: { padding: spacing.xl, gap: spacing.lg, paddingBottom: spacing.xxxl },
  contentPhone: { paddingTop: 0, gap: spacing.md, paddingBottom: spacing.xxl },
  card: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    padding: spacing.md,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surfaceSecondary,
  },
  cardMobile: { flexDirection: "column", alignItems: "stretch", gap: spacing.sm },
  customerMain: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: spacing.md },
  customerMainMobile: { width: "100%", flex: undefined },
  customerActionsMobile: { width: "100%", flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", paddingTop: spacing.xs, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
});
