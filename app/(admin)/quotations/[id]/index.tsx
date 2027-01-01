import { referrerLabel } from "@/src/utils/referrer";
import Feather from "@expo/vector-icons/Feather";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "@/src/components/AppText";
import { SafeAreaView } from "react-native-safe-area-context";

import { MarkQuotationSentSheet } from "@/src/components/MarkQuotationSentSheet";
import { ActivityTimeline, TimelineEvent } from "@/src/components/ActivityTimeline";
import { useBp } from "@/src/design/responsive";
import { Alert, Button, Card, IconButton, PageHeader, PriceTag, StatusBadge } from "@/src/components/ui";
import { ConfirmDialog } from "@/src/components/ds";
import { BottomSheet } from "@/src/components/BottomSheet";
import { api } from "@/src/api/client";
import { WhatsAppQuotationSheet, prepareQuotationWhatsAppDraft, type WhatsAppQuotationDraft } from "@/src/components/quotation/WhatsAppQuotationSheet";
import { ChangeQuotationCustomerSheet } from "@/src/components/quotation/sheets/ChangeQuotationCustomerSheet";
import { toast } from "@/src/components/Toast";
import { downloadApiFile } from "@/src/utils/downloadFile";
import { colors, money, radius, spacing, type } from "@/src/theme/tokens";
import { useRequireFloorAccess } from "@/src/hooks/use-floor-access";
import { useActionAccess } from "@/src/hooks/use-permissions";
import { useAuth } from "@/src/state/auth";
import { quotationDisplayStatus } from "@/src/utils/quotationStatus";
import { quotationActivityDate } from "@/src/utils/quotationActivityDate";
import { quotationLoadMessage, type QuotationCompletion } from "@/src/components/quotation/helpers/loadQuotation";
import { wcCombinations } from "@/src/components/quotation/helpers/concealedParts";

type Line = { id: string; product_id: string; sku: string; name: string; qty: number; unit_price: number; mrp?: number | null; net_amount?: number | null; discount_pct: number | null; room?: string; description?: string | null; category_id?: string | null; godown_stock_id?: string | null; godown_source_customer_name?: string | null; godown_source_purchased_at?: string | null; godown_allocated_at?: string | null; included_for_line_id?: string | null; included_part_role?: "seat_cover" | null; availability?: "Coming Soon" | null };
type Quotation = {
  id: string; number: string; customer_name: string; status: string; floor_id?: string;
  purchase_completion_status?: "active" | "completed";
  customer_outcome?: "won" | "lost" | null;
  customer_id?: string; referrer_id?: string | null; referrer_name?: string | null; referrer_type?: string | null;
  updated_at?: string;
  phone_snapshot?: string | null;
  sent_at?: string | null; sent_by_name?: string | null; first_followup_due_date?: string | null;
  first_followup_interval_days?: number | null;
  items: Line[]; rooms: string[]; subtotal: number; discount_total: number;
  grand_total: number; created_at: string; notes?: string;
  created_by_name: string;
  project_discount_pct?: number;
  category_discounts?: Record<string, number>;
};
type Breakdown = {
  lines: { line_id: string; discount_pct: number; discount_source: string; discount_amount: number; gross: number; net: number; total: number }[];
  totals: { subtotal: number; discount_total: number; grand_total: number };
  project_discount_pct: number;
  category_discounts: Record<string, number>;
};

function savedDiscountPercent(line: Line) {
  const gross = line.qty * line.unit_price;
  if (line.net_amount == null || gross <= 0) return line.discount_pct ?? 0;
  return Math.round((1 - line.net_amount / gross) * 10_000) / 100;
}

const NEXT_STATUS: Record<string, string> = {
  pending_approval: "approved",
};
const REASSIGNABLE_STATUSES = new Set(["draft", "pending_approval", "sent"]);

type PoStub = { id: string; number: string; brand_name?: string | null; status: string; grand_total: number };

export default function QuotationDetail() {
  const floorReady = useRequireFloorAccess("first-floor");
  const { id, changeCustomer } = useLocalSearchParams<{ id: string; changeCustomer?: string }>();
  const router = useRouter();
  const { isPhone } = useBp();
  const isTablet = !isPhone;
  const { staff } = useAuth();
  const canMarkSent = useActionAccess("quotations", "update", !!staff && !["worker", "warehouse"].includes(staff.role));
  const canCopy = useActionAccess("quotations", "create", !!staff && !["worker", "warehouse"].includes(staff.role));
  const canExport = useActionAccess("quotations", "export");

  const [q, setQ] = useState<Quotation | null>(null);
  const [breakdown, setBreakdown] = useState<Breakdown | null>(null);
  const [timeline, setTimeline] = useState<TimelineEvent[]>([]);
  const [linkedPos, setLinkedPos] = useState<PoStub[]>([]);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [pdfOptionsOpen, setPdfOptionsOpen] = useState(false);
  const [markSentOpen, setMarkSentOpen] = useState(false);
  const [changeCustomerOpen, setChangeCustomerOpen] = useState(changeCustomer === "1");
  const [markSentError, setMarkSentError] = useState<string | null>(null);
  const [markingSent, setMarkingSent] = useState(false);
  const sentRequest = useRef(false);
  const [exportingExcel, setExportingExcel] = useState(false);
  const excelRequest = useRef(false);
  const [whatsappDraft, setWhatsappDraft] = useState<WhatsAppQuotationDraft | null>(null);
  const [preparingWhatsApp, setPreparingWhatsApp] = useState(false);
  const prepareWhatsApp = async () => {
    if (!q || preparingWhatsApp) return;
    setPreparingWhatsApp(true); setActionError(null);
    try { setWhatsappDraft(await prepareQuotationWhatsAppDraft(q.id, q.floor_id || "first-floor")); }
    catch (error: any) { setActionError(error?.detail || "Could not prepare the PDF for sharing."); }
    finally { setPreparingWhatsApp(false); }
  };
  const [deleting, setDeleting] = useState(false);
  const [advancing, setAdvancing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [relatedError, setRelatedError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [breakdownLoading, setBreakdownLoading] = useState(true);
  const [relatedLoading, setRelatedLoading] = useState(true);
  const requestRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeRef = useRef(false);
  const contextRef = useRef("");
  const context = `${id}:${floorReady}`;
  contextRef.current = context;
  const breakdownByLine = useMemo(() => new Map(breakdown?.lines.map(line => [line.line_id, line]) || []), [breakdown]);
  const wcGroups = useMemo(() => wcCombinations(q?.items ?? [], Object.fromEntries((q?.items ?? []).map(item => [
    item.id, { net: breakdownByLine.get(item.id)?.net ?? item.net_amount ?? item.qty * item.unit_price },
  ]))), [q?.items, breakdownByLine]);

  const load = useCallback(async (background = false) => {
    if (!activeRef.current || !id || !floorReady || contextRef.current !== context) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const requestId = ++requestRef.current;
    const isCurrent = () => !controller.signal.aborted && requestId === requestRef.current && contextRef.current === context;
    const options = { floorId: "first-floor", signal: controller.signal };
    setLoadError(null);
    setRelatedError(false);
    setBreakdownLoading(true); setRelatedLoading(true);
    if (!background) {
      setLoading(true);
      setBreakdown(null); setTimeline([]); setLinkedPos([]);
    }
    const quotationId = encodeURIComponent(id);
    const path = `/quotations/${quotationId}`;
    try {
      const doc = await api.get<Quotation>(`${path}?view=editor`, options);
      if (!isCurrent()) return;
      setQ(doc);
    } catch (error) {
      if (!isCurrent()) return;
      if (background) setRelatedError(true);
      else { setQ(null); setLoadError(quotationLoadMessage(error)); }
      setBreakdownLoading(false); setRelatedLoading(false);
      return;
    } finally {
      if (isCurrent() && !background) setLoading(false);
    }

    const related = <T,>(url: string, publish: (value: T) => void) => api.get<T>(url, options)
      .then(value => { if (isCurrent()) publish(value); })
      .catch(() => { if (isCurrent()) setRelatedError(true); });
    void related<Breakdown>(`${path}/breakdown`, setBreakdown)
      .finally(() => { if (isCurrent()) setBreakdownLoading(false); });
    void related<QuotationCompletion>(`${path}/completion`, completion => {
      setQ(current => current?.id === id ? { ...current, ...completion } : current);
    });
    void Promise.all([
      related<TimelineEvent[]>(`/activity/quotation/${quotationId}`, setTimeline),
      related<PoStub[]>(`/purchase-orders?quotation_id=${quotationId}`, setLinkedPos),
    ]).finally(() => { if (isCurrent()) setRelatedLoading(false); });
  }, [id, floorReady, context]);
  useEffect(() => {
    activeRef.current = true;
    setQ(null); setLoading(true);
    void load();
    return () => { activeRef.current = false; requestRef.current += 1; abortRef.current?.abort(); };
  }, [load]);
  useEffect(() => {
    if (changeCustomer !== "1") return;
    setChangeCustomerOpen(true);
    router.setParams({ changeCustomer: "" });
  }, [changeCustomer, router]);

  const openPdf = async (includeDimensions: boolean) => {
    const name = (q?.customer_name || "Customer").replace(/[\\\\/:*?\"<>|]/g, "").trim().replace(/\s+/g, " ") || "Customer";
    await downloadApiFile(`/quotations/${id}/pdf?include_dimensions=${includeDimensions}`, `${name}.pdf`, "quotation PDF", q?.floor_id || "first-floor");
  };
  const openPpt = async () => {
    if (!q) return;
    const name = (q.customer_name || "Customer").replace(/[\\/:*?"<>|]/g, "").trim().replace(/\s+/g, " ") || "Customer";
    const date = new Date().toLocaleDateString("en-GB").replace(/\//g, "-");
    await downloadApiFile(`/quotations/${id}/pptx`, `${name} PPT ${date}.pptx`, "product PPT", q.floor_id || "first-floor");
  };

  const openExcel = async () => {
    if (!q || excelRequest.current) return;
    excelRequest.current = true;
    setExportingExcel(true);
    try {
      const name = q.customer_name.replace(/[\\/:*?"<>|]/g, "").trim() || "Customer";
      await downloadApiFile(`/quotations/${encodeURIComponent(q.id)}/xlsx`, `${name} Quotation.xlsx`, "quotation Excel", q.floor_id || "first-floor");
    } finally {
      excelRequest.current = false;
      setExportingExcel(false);
    }
  };

  const markSent = async (followupDays: number) => {
    if (!q || !canMarkSent || sentRequest.current) return;
    sentRequest.current = true;
    setMarkingSent(true);
    setMarkSentError(null);
    try {
      const updated = await api.post<Quotation>(`/quotations/${encodeURIComponent(q.id)}/mark-sent`, {
        expected_updated_at: q.updated_at, followup_days: followupDays,
      }, { floorId: q.floor_id || "first-floor" });
      if (contextRef.current !== context) return;
      setQ(previous => ({ ...previous, ...updated, purchase_completion_status: previous?.purchase_completion_status }));
      setMarkSentOpen(false);
      void load(true);
    } catch (error: any) {
      if (contextRef.current === context) setMarkSentError(typeof error?.detail === "string" ? error.detail : "Could not mark this quotation as sent. Try again.");
    } finally {
      sentRequest.current = false;
      setMarkingSent(false);
    }
  };

  const advance = async () => {
    if (!q || advancing) return;
    const next = NEXT_STATUS[q.status];
    if (!next) return;
    setAdvancing(true); setActionError(null);
    try {
      const updated = await api.patch<Quotation>(`/quotations/${id}`, { status: next, reason: `Marked ${next}` });
      setQ(updated);
    } catch (error: any) { setActionError(error?.detail || "Could not update this quotation. Try again."); }
    finally { setAdvancing(false); }
  };

  const deleteQuotation = async () => {
    setDeleting(true);
    try {
      await api.delete(`/quotations/${id}`);
      setDeleteOpen(false);
      router.replace("/(admin)/quotations" as any);
    } catch (e: any) {
      // Keep the dialog open so a manager can read/retry after a protected
      // order/payment response rather than losing the failure context.
      setActionError(e?.detail || "Quotation could not be deleted");
      setDeleteOpen(false);
    } finally { setDeleting(false); }
  };

  if (loading) return <View style={styles.centered}><ActivityIndicator color={colors.brand} /></View>;
  if (loadError || !q) return (
    <View style={styles.centered}>
      <Text accessibilityRole="alert" style={type.titleMd}>Unable to load quotation</Text>
      <Text style={type.bodyMuted}>{loadError || "This quotation could not be found."}</Text>
      <Button label="Retry" onPress={() => void load()} />
      <Button label="Return to Quotations" variant="secondary" onPress={() => router.replace("/(admin)/quotations")} />
    </View>
  );

  const canReplace = canMarkSent && !q.customer_outcome && q.purchase_completion_status !== "completed"
    && !linkedPos.length && REASSIGNABLE_STATUSES.has(q.status);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.surface }} edges={isPhone ? [] : ["top"]}>
      <ScrollView contentContainerStyle={[
        styles.content,
        { paddingHorizontal: isPhone ? spacing.lg : spacing.xl, paddingTop: isPhone ? spacing.md : spacing.xl },
      ]}>
      <PageHeader title={q.number} overline="Quotation" back={() => router.back()} actions={isPhone ? undefined : (
        <View style={{ flexDirection: "row", gap: isPhone ? 4 : 8, alignItems: "center", flexShrink: 0 }}>
          {isPhone ? (
            <IconButton icon="edit-3" tone="surface" onPress={() => router.push(`/(admin)/quotations/new?quotationId=${encodeURIComponent(id)}` as any)} testID="edit-quotation" accessibilityLabel="Edit quotation" />
          ) : <Button label="Edit" icon="edit-3" variant="secondary" size="sm" onPress={() => router.push(`/(admin)/quotations/new?quotationId=${encodeURIComponent(id)}` as any)} testID="edit-quotation" />}
          {!isPhone ? <Button label="Product PPT" icon="image" variant="secondary" size="sm" onPress={openPpt} testID="download-ppt" /> : null}
          {isPhone ? (
            <IconButton icon="trash-2" tone="danger" onPress={() => setDeleteOpen(true)} testID="delete-quotation" accessibilityLabel="Delete quotation" />
          ) : <Button label="Delete" icon="trash-2" variant="danger" size="sm" onPress={() => setDeleteOpen(true)} testID="delete-quotation" />}
          {NEXT_STATUS[q.status] ? (
            isPhone ? (
              <IconButton icon="check" tone="brand" disabled={advancing} onPress={advance} testID="advance-status" accessibilityLabel={`Mark ${NEXT_STATUS[q.status].replace("_", " ")}`} />
            ) : (
              <Button label={isTablet ? `Mark ${NEXT_STATUS[q.status].replace("_", " ")}` : "Mark"} icon="check" size="sm" disabled={advancing} onPress={advance} testID="advance-status" />
            )
          ) : null}
        </View>
      )} />
      {isPhone ? <View style={styles.phoneHeaderActions}>
        <IconButton icon="edit-3" tone="surface" onPress={() => router.push(`/(admin)/quotations/new?quotationId=${encodeURIComponent(id)}` as any)} testID="edit-quotation" accessibilityLabel="Edit quotation" />
        <IconButton icon="trash-2" tone="danger" onPress={() => setDeleteOpen(true)} testID="delete-quotation" accessibilityLabel="Delete quotation" />
        {NEXT_STATUS[q.status] ? <IconButton icon="check" tone="brand" disabled={advancing} onPress={advance} testID="advance-status" accessibilityLabel={`Mark ${NEXT_STATUS[q.status].replace("_", " ")}`} /> : null}
      </View> : null}

        {actionError ? <Alert tone="error" title="Action not completed" description={actionError} /> : null}
        {relatedError ? <Alert tone="warning" title="Some related records are unavailable" description="Order links or activity may be incomplete. Reload to refresh them." /> : null}
        {/* Document summary */}
        <View style={styles.hero} testID="quotation-detail-summary">
          <StatusBadge status={q.customer_outcome || quotationDisplayStatus(q.status)} />
          {q.customer_outcome ? <Text style={[type.caption, { marginTop: spacing.sm }]} testID="quotation-customer-outcome">{q.customer_outcome === "won" ? "Won Customer" : "Lost Customer"} recorded. Create a new quotation for a new sale.</Text> : null}
          {q.purchase_completion_status === "completed" ? <Text style={[type.caption, { color: colors.success, marginTop: spacing.sm }]}>100% completed</Text> : null}
          <Text accessibilityRole="header" aria-level={2} style={[type.titleLg, { marginTop: 10 }]} numberOfLines={2}>{q.customer_name || "Unknown customer"}</Text>
          <Text style={[type.bodyMuted, { marginTop: 4 }]}>
            Prepared by {q.created_by_name} · Last activity {quotationActivityDate(q)}
          </Text>
          {q.sent_at ? <Text accessibilityLiveRegion="polite" style={type.bodyMuted} testID="quotation-sent-at">
            Sent {new Date(q.sent_at).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" })}
            {q.sent_by_name ? ` by ${q.sent_by_name}` : ""}
            {q.first_followup_due_date ? ` · First follow-up ${new Date(q.first_followup_due_date).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })}` : ""}
            {q.first_followup_interval_days ? ` (${q.first_followup_interval_days} ${q.first_followup_interval_days === 1 ? "day" : "days"})` : ""}
          </Text> : null}
          {q.referrer_id || q.referrer_name ? <View style={{ marginTop: spacing.sm, gap: spacing.xs }}>
            <Text style={type.bodyMuted}>Architect / interior designer: {referrerLabel(q)}</Text>
            {q.customer_id ? <Button label="View reference and customers brought" variant="secondary" size="sm" onPress={() => router.push(`/(admin)/customers/${q.customer_id}` as any)} /> : null}
          </View> : null}
          <View style={styles.heroDivider} />
          <View style={[styles.heroTotalRow, isPhone && styles.heroTotalRowPhone]}>
            <View>
              <Text style={type.caption}>Grand total</Text>
              <PriceTag price={q.grand_total} size="xl" />
            </View>
            {!q.customer_outcome && q.status !== "ordered" && q.items.length > 0 ? (
              <Pressable
                onPress={() => router.push(`/(admin)/quotations/${id}/place-order` as any)}
                style={({ pressed }) => [styles.placeOrder, { opacity: pressed ? 0.88 : 1 }]}
                testID="place-order-btn"
              >
                <Feather name="shopping-cart" size={14} color={colors.brand} />
                <Text style={styles.placeOrderText}>Place Order</Text>
              </Pressable>
            ) : null}
          </View>
          <View style={{ marginTop: spacing.md, flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
            {q.updated_at && (canCopy || canReplace) ? <Button label="Change customer / Copy quotation" icon="users"
              variant="secondary" testID="open-quotation-customer-change" onPress={() => setChangeCustomerOpen(true)} /> : null}
            {canMarkSent && q.status === "draft" && !q.customer_outcome ? (
              <Button label="Mark as sent" icon="check" disabled={!q.items.length}
                onPress={() => { setMarkSentError(null); setMarkSentOpen(true); }} testID="mark-quotation-sent" />
            ) : null}
            {canExport ? <>
              <Button label="Download PDF" icon="download" variant="secondary" onPress={() => setPdfOptionsOpen(true)} testID="download-pdf" />
              <Button label="Download Excel" icon="download" variant="secondary" loading={exportingExcel}
                disabled={exportingExcel} onPress={() => void openExcel()} testID="download-excel" />
              <Button label="Share PDF" icon="message-circle" variant="secondary" loading={preparingWhatsApp}
                disabled={!q.items.length || preparingWhatsApp} onPress={() => void prepareWhatsApp()} testID="quotation-whatsapp-draft" />
            </> : null}
          </View>
          {isPhone ? <View style={{ marginTop: 12, alignSelf: "flex-start" }}><Button label="Download product PPT" icon="image" variant="secondary" size="sm" onPress={openPpt} testID="download-ppt" /></View> : null}
        </View>

        {/* Line items — tablet: table, phone: stacked cards */}
        {breakdownLoading ? <Text accessibilityLiveRegion="polite" style={type.bodyMuted}>Loading discount breakdown…</Text> : null}
        {isTablet ? (
          <Card style={{ padding: 0 }} variant="flat">
            <View style={styles.tableHead}>
              <Text style={[type.overline, { width: 40 }]}>#</Text>
              <Text style={[type.overline, { flex: 1 }]}>Item</Text>
              <Text style={[type.overline, { width: 60, textAlign: "right" }]}>QTY</Text>
              <Text style={[type.overline, { width: 100, textAlign: "right" }]}>RATE</Text>
              <Text style={[type.overline, { width: 70, textAlign: "right" }]}>DISC%</Text>
              <Text style={[type.overline, { width: 110, textAlign: "right" }]}>AMOUNT</Text>
            </View>
            {q.items.map((it, i) => {
              const br = breakdownByLine.get(it.id);
              const pct = br?.discount_pct ?? savedDiscountPercent(it);
              const combination = wcGroups[it.id];
              const linkedSeat = it.included_for_line_id && it.included_part_role === "seat_cover";
              const source = br?.discount_source ?? (it.discount_pct != null ? "product" : "none");
              return (
                <View key={it.id} style={[styles.tableRow, (combination || linkedSeat) && styles.wcGroup, linkedSeat && styles.wcSeat]}>
                  <Text style={[type.mono, { width: 40 }]}>{String(i + 1).padStart(2, "0")}</Text>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 14, fontFamily: type.titleMd.fontFamily, fontWeight: "600", color: colors.onSurface }} numberOfLines={2}>{it.name}</Text>
                    <Text style={type.caption}>{it.sku}{it.room ? ` · ${it.room}` : ""}{it.availability ? ` · ${it.availability}` : ""}</Text>
                    {linkedSeat ? <Text style={type.caption}>Linked seat cover</Text> : null}
                    {combination ? <Text style={type.caption}>Combined MRP {money(combination.mrp)} · Quoted total {money(combination.net)}</Text> : null}
                    <GodownProvenance item={it} />
                  </View>
                  <Text style={[type.mono, { width: 60, textAlign: "right" }]} numberOfLines={1}>{it.qty}</Text>
                  <Text style={[type.mono, { width: 100, textAlign: "right" }]} numberOfLines={1}>{money(it.unit_price)}</Text>
                  <View style={{ width: 70, alignItems: "flex-end" }}>
                    <Text style={type.mono}>{pct}%</Text>
                    {source !== "none" && source !== "product" ? <Text style={[type.caption, { fontSize: 10 }]}>via {source}</Text> : null}
                  </View>
                  <Text style={{ width: 110, textAlign: "right", fontSize: 14, fontFamily: type.titleMd.fontFamily, fontWeight: "700", fontVariant: ["tabular-nums"], color: colors.onSurface }} numberOfLines={1}>
                    {money(br?.total ?? it.net_amount ?? it.qty * it.unit_price * (1 - pct / 100))}
                  </Text>
                </View>
              );
            })}
          </Card>
        ) : (
          <View style={{ gap: spacing.sm }}>
            {q.items.map((it, i) => {
              const br = breakdownByLine.get(it.id);
              const pct = br?.discount_pct ?? savedDiscountPercent(it);
              const combination = wcGroups[it.id];
              const linkedSeat = it.included_for_line_id && it.included_part_role === "seat_cover";
              const lineTotal = br?.total ?? it.net_amount ?? it.qty * it.unit_price * (1 - pct / 100);
              return (
                <View key={it.id} style={[styles.mobileLineCard, (combination || linkedSeat) && styles.wcGroup, linkedSeat && styles.wcSeat]} testID={`quotation-line-${it.id}`}>
                  <View style={{ flexDirection: "row", gap: spacing.sm, alignItems: "flex-start" }}>
                    <View style={styles.lineIdx}>
                      <Text style={styles.lineIdxText}>{String(i + 1).padStart(2, "0")}</Text>
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ fontSize: 14, fontFamily: type.titleMd.fontFamily, fontWeight: "600", color: colors.onSurface }} numberOfLines={2}>{it.name}</Text>
                      <Text style={[type.caption, { marginTop: 2 }]}>{it.sku}{it.room ? ` · ${it.room}` : ""}{it.availability ? ` · ${it.availability}` : ""}</Text>
                      {linkedSeat ? <Text style={type.caption}>Linked seat cover</Text> : null}
                      {combination ? <Text style={type.caption}>Combined MRP {money(combination.mrp)} · Quoted total {money(combination.net)}</Text> : null}
                      <GodownProvenance item={it} />
                    </View>
                  </View>
                  <View style={styles.lineMeta}>
                    <View style={styles.metaCol}>
                      <Text style={type.caption}>Qty</Text>
                      <Text style={styles.metaValue}>{it.qty}</Text>
                    </View>
                    <View style={styles.metaCol}>
                      <Text style={type.caption}>Rate</Text>
                      <Text style={styles.metaValue} numberOfLines={1}>{money(it.unit_price)}</Text>
                    </View>
                    <View style={styles.metaCol}>
                      <Text style={type.caption}>Disc</Text>
                      <Text style={styles.metaValue}>{pct}%</Text>
                    </View>
                    <View style={[styles.metaCol, { alignItems: "flex-end" }]}>
                      <Text style={type.caption}>Total</Text>
                      <Text style={[styles.metaValue, { color: colors.brand }]} numberOfLines={1}>{money(lineTotal)}</Text>
                    </View>
                  </View>
                </View>
              );
            })}
          </View>
        )}

        {/* Totals card */}
        <Card variant="flat" testID="quotation-detail-totals">
          <View style={{ gap: 8 }}>
            {q.project_discount_pct ? (
              <Row label="Project discount" value={`${q.project_discount_pct}%`} />
            ) : null}
            {q.category_discounts && Object.keys(q.category_discounts).length ? (
              <Row label="Category discounts" value={`${Object.keys(q.category_discounts).length} rules`} />
            ) : null}
            <Row label="Subtotal" value={money(q.subtotal)} />
            <Row label="Discount" value={`- ${money(q.discount_total)}`} />
            <View style={styles.totalRow}>
              <Text style={{ fontSize: 15, fontFamily: type.titleMd.fontFamily, fontWeight: "700", color: colors.onSurface }}>Grand total</Text>
              <Text style={{ fontSize: 22, fontFamily: type.displayMd.fontFamily, fontWeight: "700", fontVariant: ["tabular-nums"], color: colors.onSurface, letterSpacing: -0.3 }} numberOfLines={1}>
                {money(q.grand_total)}
              </Text>
            </View>
          </View>
        </Card>

        {q.notes ? (
          <Card variant="flat">
            <Text style={type.overline}>Notes</Text>
            <Text style={[type.body, { color: colors.onSurfaceSecondary, marginTop: 6, lineHeight: 22 }]}>{q.notes}</Text>
          </Card>
        ) : null}

        {linkedPos.length > 0 ? (
          <Card variant="flat">
            <Text style={type.overline}>Linked Purchase Orders</Text>
            <View style={{ gap: 8, marginTop: spacing.md }}>
              {linkedPos.map((po) => (
                <Pressable
                  key={po.id}
                  testID={`linked-po-${po.id}`}
                  onPress={() => router.push(`/(admin)/purchase-orders/${po.id}` as any)}
                  style={[styles.linkedPoRow, isPhone && styles.linkedPoRowPhone]}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[type.mono, { fontSize: 12 }]}>{po.number}</Text>
                    <Text style={{ fontSize: 13, fontFamily: type.titleMd.fontFamily, fontWeight: "600", marginTop: 2, color: colors.onSurface }}>{po.brand_name || "—"}</Text>
                  </View>
                  <View style={[styles.linkedPoMeta, isPhone && styles.linkedPoMetaPhone]}>
                    <StatusBadge status={po.status} />
                    <Text style={[styles.linkedPoTotal, isPhone && styles.linkedPoTotalPhone]} numberOfLines={1}>{money(po.grand_total)}</Text>
                    <Feather name="chevron-right" size={14} color={colors.onSurfaceMuted} />
                  </View>
                </Pressable>
              ))}
            </View>
          </Card>
        ) : null}

        <Card variant="flat">
          <Text style={type.overline}>Activity</Text>
          <View style={{ marginTop: spacing.md }}>
            <ActivityTimeline events={timeline} emptyLabel={relatedLoading ? "Loading activity…" : "No activity yet — every mutation from now on will land here."} />
          </View>
        </Card>
      </ScrollView>
      <WhatsAppQuotationSheet draft={whatsappDraft} onClose={() => setWhatsappDraft(null)} onSent={() => void load(true)} />
      {changeCustomerOpen && q.updated_at && (canCopy || canReplace) ? <ChangeQuotationCustomerSheet key={q.id}
        quotation={q} canCopy={canCopy} canReplace={canReplace} onClose={() => setChangeCustomerOpen(false)}
        onComplete={(updated, action) => {
          if (!activeRef.current || contextRef.current !== context) return;
          setChangeCustomerOpen(false);
          if (action === "copy") {
            toast.success(`Created ${updated.number}`);
            router.replace(`/(admin)/quotations/${encodeURIComponent(updated.id)}` as any);
          } else {
            setQ(updated);
            toast.success("Quotation customer replaced");
            void load(true);
          }
        }} /> : null}
      <MarkQuotationSentSheet visible={markSentOpen} error={markSentError} saving={markingSent}
        onClose={() => { if (!sentRequest.current) setMarkSentOpen(false); }}
        onConfirm={followupDays => void markSent(followupDays)} />
      <BottomSheet visible={pdfOptionsOpen} onClose={() => setPdfOptionsOpen(false)} title="Download quotation PDF" testID="quotation-detail-pdf-options">
        <View style={{ gap: spacing.sm, paddingBottom: spacing.lg }}>
          <Text style={type.bodyMuted}>Include Vitra dimension diagrams in this PDF?</Text>
          <Button label="Include dimension photos" icon="image" onPress={() => { setPdfOptionsOpen(false); void openPdf(true); }} testID="detail-pdf-include-dimensions" />
          <Button label="Exclude dimension photos" icon="file-text" variant="secondary" onPress={() => { setPdfOptionsOpen(false); void openPdf(false); }} testID="detail-pdf-exclude-dimensions" />
        </View>
      </BottomSheet>
      <ConfirmDialog
        visible={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={deleteQuotation}
        title="Delete this quotation?"
        description="This removes the quotation, linked follow-ups, and unpaid payment records. Completed payments and purchase orders are protected."
        confirmLabel="Delete quotation"
        tone="danger"
        loading={deleting}
        testID="confirm-delete-quotation"
      />
    </SafeAreaView>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: spacing.sm }}>
      <Text style={type.bodyMuted} numberOfLines={1}>{label}</Text>
      <Text style={{ fontSize: 14, fontFamily: type.bodyStrong.fontFamily, fontWeight: "500", fontVariant: ["tabular-nums"], color: colors.onSurface, flexShrink: 0 }} numberOfLines={1}>{value}</Text>
    </View>
  );
}

function GodownProvenance({ item }: { item: Line }) {
  if (!item.godown_stock_id) return null;
  const purchased = item.godown_source_purchased_at ? new Date(item.godown_source_purchased_at).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "date not recorded";
  return <View style={styles.godownTag}><Feather name="archive" size={11} color={colors.brand} /><Text style={styles.godownText}>From godown · {item.godown_source_customer_name || "source not recorded"} · purchased {purchased}</Text></View>;
}

const styles = StyleSheet.create({
  content: { width: "100%", maxWidth: 1120, alignSelf: "center", gap: spacing.lg, paddingBottom: spacing.huge },
  phoneHeaderActions: { flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: spacing.sm, marginTop: -spacing.sm },
  heroTotalRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "flex-end", gap: spacing.md },
  heroTotalRowPhone: { flexWrap: "wrap", alignItems: "center" },
  centered: {
    flex: 1, alignItems: "center", justifyContent: "center",
    gap: spacing.md, padding: spacing.xl, backgroundColor: colors.surface,
  },
  topbar: {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between",
    paddingHorizontal: spacing.lg, paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    backgroundColor: colors.surface,
    gap: spacing.sm,
  },
  hero: {
    backgroundColor: colors.surfaceSecondary,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    padding: spacing.lg,
  },
  heroDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
    marginVertical: spacing.md,
  },
  placeOrder: {
    flexDirection: "row", alignItems: "center", gap: 6,
    paddingHorizontal: 12, paddingVertical: 8,
    borderRadius: radius.md,
    backgroundColor: colors.brandTint,
    borderWidth: 1, borderColor: colors.brandBorder,
  },
  placeOrderText: {
    fontSize: 13, fontFamily: type.titleMd.fontFamily,
    fontWeight: "600", color: colors.brand,
  },
  godownTag: { marginTop: 5, flexDirection: "row", gap: 4, padding: 6, borderRadius: 6, backgroundColor: colors.brandTint },
  godownText: { flex: 1, fontSize: 10, lineHeight: 14, color: colors.onSurfaceSecondary },
  tableHead: {
    flexDirection: "row",
    padding: spacing.md,
    backgroundColor: colors.surfaceTertiary,
    borderTopLeftRadius: radius.lg, borderTopRightRadius: radius.lg,
    alignItems: "center", gap: 8,
  },
  wcGroup: { borderLeftWidth: 3, borderLeftColor: colors.brandBorder },
  wcSeat: { marginLeft: 8 },
  tableRow: {
    flexDirection: "row", padding: spacing.md, alignItems: "center", gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.divider,
  },
  mobileLineCard: {
    backgroundColor: colors.surfaceSecondary,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    padding: spacing.md, gap: spacing.md,
  },
  lineIdx: {
    width: 28, height: 28, borderRadius: 8,
    backgroundColor: colors.brandTint,
    alignItems: "center", justifyContent: "center",
  },
  lineIdxText: {
    fontSize: 11, fontFamily: type.titleMd.fontFamily,
    fontWeight: "700", color: colors.brand,
    fontVariant: ["tabular-nums"],
  },
  lineMeta: {
    flexDirection: "row", justifyContent: "space-between",
    paddingTop: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.divider,
  },
  metaCol: { gap: 2, minWidth: 60 },
  metaValue: {
    fontSize: 13, fontFamily: type.titleMd.fontFamily,
    fontWeight: "600", color: colors.onSurface,
    fontVariant: ["tabular-nums"],
  },
  totalRow: {
    flexDirection: "row", justifyContent: "space-between", alignItems: "center",
    paddingTop: spacing.md,
    marginTop: 6,
    borderTopWidth: 1, borderColor: colors.borderStrong,
  },
  linkedPoRow: {
    flexDirection: "row", alignItems: "center", gap: spacing.md,
    padding: spacing.md, borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  linkedPoRowPhone: { alignItems: "flex-start", gap: spacing.sm },
  linkedPoMeta: { flexDirection: "row", alignItems: "center", gap: spacing.md, flexShrink: 0 },
  linkedPoMetaPhone: { flexDirection: "column", alignItems: "flex-end", gap: 4 },
  linkedPoTotal: { width: 100, textAlign: "right", fontFamily: type.titleMd.fontFamily, fontWeight: "600", fontVariant: ["tabular-nums"], color: colors.onSurface },
  linkedPoTotalPhone: { width: undefined, maxWidth: 120 },
});
