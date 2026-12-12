// frontend/app/(admin)/tiles/orders/brands/[brandId].tsx
// Ground Floor → Tiles → Tile Orders → Brands → Brand Detail — this
// BRAND's Customer Orders only (Qutone, Dimore, Kajaria… never mixes in
// another brand's orders, and never groups by dealer/supplier company —
// see services/domain_outbox.py, PurchaseOrder.brand_id/brand_name is set
// once per-brand at order-placement time). Ordered/Released/Remaining are
// the only columns here; tapping a row opens the order for Release only.
import { formatTileQuantities } from "@/src/utils/tileOrderQuantities";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Text } from "@/src/components/AppText";

import { tileOrdersApi, type BrandOrderRow, type BrandOrdersKpi } from "@/src/api/tileOrders";
import { toast } from "@/src/components/Toast";
import {
  BackLink, Button, OperationStatus, PageHeader, PageShell, Section, Stat, StatRow,
} from "@/src/components/tiles/TileLayout";
import { AgeingBadge, StatusPill, WorkflowRail } from "@/src/components/tiles/TileOrderStatusUI";
import { CellLink, CellMono, CellNumber, CellTitle, DataTable, type Column } from "@/src/components/tiles/TileTable";
import { useRequireFloorAccess } from "@/src/hooks/use-floor-access";
import { spacing, type } from "@/src/theme/tokens";
import { Disclosure } from "@/src/design/Disclosure";
import { ExcelExportButton } from "@/src/components/ExcelExportButton";
import { collectTileExportRows } from "@/src/utils/tileOrdersExcel";

export default function BrandDashboardScreen() {
  useRequireFloorAccess("ground-floor");
  const { brandId } = useLocalSearchParams<{ brandId: string }>();
  const router = useRouter();
  const [kpi, setKpi] = useState<BrandOrdersKpi | null>(null);
  const [orders, setOrders] = useState<BrandOrderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [failedPage, setFailedPage] = useState(1);
  const activeScope = useRef({ brandId, active: true });
  if (activeScope.current.brandId !== brandId) activeScope.current = { brandId, active: true };
  const scope = activeScope.current;
  const pendingRequest = useRef<{ scope: typeof scope; controller: AbortController } | null>(null);

  const load = useCallback(async (nextPage = 1) => {
    if (!brandId || !scope.active || activeScope.current !== scope || pendingRequest.current?.scope === scope) return;
    const request = { scope, controller: new AbortController() };
    pendingRequest.current = request;
    setLoading(true);
    setLoadError(null);
    setFailedPage(nextPage);
    try {
      const r = await tileOrdersApi.brandOrders(brandId, { page: nextPage, page_size: 30 }, request.controller.signal);
      if (!scope.active || activeScope.current !== scope || pendingRequest.current !== request) return;
      setKpi(r.kpi);
      setOrders(r.orders);
      setPage(nextPage);
      setHasMore(r.has_more);
    } catch (e: any) {
      if (!scope.active || activeScope.current !== scope || pendingRequest.current !== request) return;
      const message = e?.detail || "Could not load brand orders";
      setLoadError(message);
      toast.error(message);
    } finally {
      if (pendingRequest.current === request) {
        pendingRequest.current = null;
        if (scope.active && activeScope.current === scope) setLoading(false);
      }
    }
  }, [brandId, scope]);

  useEffect(() => {
    scope.active = true;
    setOrders([]); setKpi(null); setPage(1); setHasMore(false); setLoadError(null);
    void load(1);
    return () => {
      scope.active = false;
      if (pendingRequest.current?.scope === scope) {
        pendingRequest.current.controller.abort();
        pendingRequest.current = null;
      }
    };
  }, [load, scope]);

  const openOrder = (poId: string) => router.push(`/(admin)/tiles/orders/po/${poId}` as any);

  const columns = useMemo<Column<BrandOrderRow>[]>(() => [
    // Sized so the whole queue fits the content area beside the app sidebar on
    // a 1512px window — this is a triage screen, and an operator triaging a
    // release queue should not have to scroll sideways to see the status.
    {
      key: "customer", label: "CUSTOMER", grow: 1, minWidth: 200, mobile: "primary",
      render: (order) => <CellTitle>{order.customer_name}</CellTitle>,
    },
    {
      key: "number", label: "ORDER NO.", width: 150,
      render: (order) => <CellMono>{order.po_number}</CellMono>,
    },
    { key: "products", label: "PRODUCTS", width: 108, align: "right", render: (o) => <CellNumber value={o.total_products} /> },
    { key: "ordered", label: "ORDERED", width: 104, align: "right", render: (o) => <CellNumber value={formatTileQuantities(o.quantities_by_unit, o.total_boxes)} /> },
    { key: "released", label: "RELEASED", width: 108, align: "right", render: (o) => <CellNumber value={formatTileQuantities(o.released_by_unit, o.boxes_released)} /> },
    {
      key: "remaining", label: "REMAINING", width: 114, align: "right",
      render: (o) => <CellNumber value={formatTileQuantities(o.remaining_by_unit, o.boxes_remaining)} dim={o.boxes_remaining === 0} />,
    },
    {
      key: "waiting", label: "WAITING", width: 108, align: "center",
      render: (order) => <AgeingBadge days={order.waiting_days} band={order.ageing_band} compact />,
    },
    {
      // 180px is the floor for the longest pill, "Partially Dispatched".
      key: "status", label: "STATUS", width: 180, align: "center",
      render: (order) => <StatusPill status={order.overall_status} />,
    },
    {
      key: "action", label: "", width: 120, align: "right",
      render: () => <CellLink>Release →</CellLink>,
    },
  ], []);

  if (loading && !kpi) {
    return (
      <PageShell><PageHeader title="Brand release queue" /><OperationStatus label="Loading brand orders…" /></PageShell>
    );
  }

  return (
    <PageShell testID="tile-brand-queue-screen">
      <BackLink label="Back to Brands" testID="tile-brand-queue-back" onPress={() => { if (router.canGoBack()) router.back(); else router.replace("/(admin)/tiles/orders?tab=brands" as any); }} />

      {/* The brand's display name is not on this endpoint's rows
          (BrandOrderRow carries po/customer fields only), so the page keeps
          the generic queue title rather than inventing one from the route id. */}
      <PageHeader
        eyebrow="GROUND FLOOR · TILES"
        title="Brand release queue"
        subtitle="Every customer order this brand still owes material against."
        actions={<ExcelExportButton resource="orders" floorId="ground-floor" page="Tiles brand orders" section="Brand customer orders" filename={`brand-orders-${brandId}`} scopeKey={brandId} testID="tile-brand-queue-export" loadRows={async (signal, onProgress) => {
          const rows = await collectTileExportRows<BrandOrderRow>(async nextPage => {
            const result = await tileOrdersApi.brandOrders(brandId!, { page: nextPage, page_size: 100 }, signal);
            return { ...result, rows: result.orders };
          }, signal, onProgress);
          return [["Customer", "Order", "Products", "Ordered", "Released", "Remaining", "Waiting days", "Status"], ...rows.map(row => [row.customer_name, row.po_number, row.total_products, formatTileQuantities(row.quantities_by_unit, row.total_boxes), formatTileQuantities(row.released_by_unit, row.boxes_released), formatTileQuantities(row.remaining_by_unit, row.boxes_remaining), row.waiting_days, row.overall_status])];
        }} />}
      />

      {loading ? <OperationStatus label="Updating brand orders…" /> : null}
      {loadError ? (
        <Section>
          <View style={styles.errorBlock}>
            <Text style={type.titleSm}>{loadError}</Text>
            <Button label="Retry" variant="primary" testID="tile-brand-queue-retry" onPress={() => load(failedPage)} />
          </View>
        </Section>
      ) : null}
      {kpi ? (
        <>
          <Section>
            <Disclosure title="Release summary" summary={`${kpi.orders} orders · ${formatTileQuantities(kpi.remaining_by_unit, kpi.boxes_remaining)} remaining`}>
              <WorkflowRail active="release" testID="tile-brand-queue-workflow-rail" />
              <StatRow testID="tile-brand-queue-kpis">
                <Stat label="Orders" value={kpi.orders} />
                <Stat label="Pending" value={kpi.pending} tone={kpi.pending > 0 ? "warn" : "default"} />
                <Stat label="Released" value={kpi.ready} tone="brand" />
                <Stat label="Partial" value={kpi.partially_dispatched} />
                <Stat label="Completed" value={kpi.completed} />
                <Stat label="Units remaining" value={formatTileQuantities(kpi.remaining_by_unit, kpi.boxes_remaining)} />
                <Stat label="Units released" value={formatTileQuantities(kpi.released_by_unit, kpi.boxes_released)} />
                <Stat label="Oldest waiting" value={`${kpi.oldest_pending_days}d`} tone={kpi.oldest_pending_days > 7 ? "warn" : "default"} />
              </StatRow>
            </Disclosure>
          </Section>

          <Section>
            <DataTable
              testID="tile-brand-queue-table"
              scrollOwner="parent"
              columns={columns}
              data={orders}
              rowMinHeight={60}
              keyExtractor={(order) => order.po_id}
              rowTestID={(order) => `tile-brand-order-${order.po_id}`}
              onRowPress={(order) => openOrder(order.po_id)}
              emptyMessage="No orders for this brand yet."
            />
            {page > 1 || hasMore ? (
              <View style={styles.paging}>
                <Button label="Previous page" disabled={loading || page <= 1} testID="tile-brand-queue-previous" onPress={() => void load(page - 1)} />
                <Text style={type.caption}>Page {page}</Text>
                <Button label="Next page" disabled={loading || !hasMore} testID="tile-brand-queue-next" onPress={() => void load(page + 1)} />
              </View>
            ) : null}
          </Section>
        </>
      ) : null}
    </PageShell>
  );
}

const styles = StyleSheet.create({
  errorBlock: { alignItems: "flex-start", gap: spacing.lg },
  paging: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: spacing.sm, paddingTop: spacing.lg },
});
