// Product Editor — the single, shared "single source of truth" editor for a
// catalog product. Every entry point (Catalog product detail, Quotation
// Builder's product sheet, and any future Purchases integration) renders
// THIS SAME component and writes through the SAME PATCH /products/{id}
// endpoint — there is intentionally no second editor anywhere in the app.
//
// Historical quotations are untouched by design, not by any special-casing
// here: QuotationLineItem snapshots name/sku/unit_price/finish/colour/image
// onto the quotation document at the moment a product is added (see
// backend/models.py + the /quotations/{id}/items endpoint), so this editor
// only ever changes what FUTURE additions will copy in.
import { useEffect, useMemo, useRef, useState } from "react";
import * as ImagePicker from "expo-image-picker";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "@/src/components/AppText";

import { api } from "@/src/api/client";
import { useFloorAccess } from "@/src/hooks/use-floor-access";
import { useAuth } from "@/src/state/auth";
import { ProductImageManagerBody } from "@/src/components/catalog/ProductImageManager";
import { editableTilePricingUnit, TilePricingUnitField } from "@/src/components/catalog/TilePricingUnitField";
import { ProductImage } from "@/src/components/ProductImage";
import { toast } from "@/src/components/Toast";
import { useDeletionConfirmation } from "@/src/components/useDeletionConfirmation";
import { Button, Dropdown, Sheet, TextField } from "@/src/components/ds";
import { TILES_FLOOR_ID } from "@/src/constants/floors";
import { colors, radius, spacing, type } from "@/src/theme/tokens";
import { useBp } from "@/src/design/responsive";
import { appendImageUpload } from "@/src/utils/appendImageUpload";

type LookupItem = { id: string; name: string };

type EditableProduct = {
  id: string; name: string; sku: string; brand_id: string; category_id: string;
  family_name: string; finish: string; colour: string; variant_label: string;
  description: string; size: string; mrp: number; price: number | string; price_unit: string;
  needsPricing: boolean;
  dimension_image_urls: string[]; seat_cover_image_urls: string[];
  concealed_sku: string; concealed_name: string; concealed_price: number;
};

function editableProduct(prod: Record<string, any>): EditableProduct {
  const needsPricing = prod.price_status === "unspecified" && prod.specs?.needs_pricing === true;
  return {
    id: prod.id, name: prod.name || "", sku: prod.sku || "",
    brand_id: prod.brand_id || "", category_id: prod.category_id || "",
    variant_label: prod.variant_label || "", family_name: prod.family_name || "", finish: prod.finish || "", colour: prod.colour || "",
    description: prod.description || "", size: prod.size || "", mrp: Number(prod.mrp) || 0,
    price: needsPricing ? "" : Number(prod.price) || 0,
    price_unit: needsPricing ? "" : editableTilePricingUnit(prod.specs),
    needsPricing,
    dimension_image_urls: prod.dimension_image_urls || [],
    seat_cover_image_urls: prod.seat_cover_image_urls || [],
    concealed_sku: prod.concealed_part?.sku || prod.concealed_sku || "", concealed_name: prod.concealed_part?.name || "", concealed_price: Number(prod.concealed_part?.unit_price) || 0,
  };
}

const PREVIEW_FIELDS = new Set(["name", "sku", "description", "finish", "colour", "variant_label", "family_name"]);

const TABS = ["General", "Pricing", "Media"] as const;
type Tab = (typeof TABS)[number];

export function ProductEditor({
  productId, visible, onClose, onSaved, initialTab = "General", embeddedVariantSku, onDelete, deletesVariant, deleteError, deleteBlocked,
}: {
  productId: string | null;
  visible: boolean;
  onClose: () => void;
  /** Updates the matching product's display for metadata previews, rollback,
   * and confirmed server responses. Price/media updates require confirmation. */
  onSaved?: (updated: Record<string, unknown>) => void;
  initialTab?: Tab;
  embeddedVariantSku?: string;
  onDelete?: () => Promise<boolean>;
  deletesVariant?: boolean;
  deleteError?: string;
  deleteBlocked?: boolean;
}) {
  const { isPhone } = useBp();
  const { selectedFloorId } = useFloorAccess();
  const isTile = selectedFloorId === TILES_FLOOR_ID;
  const { staff } = useAuth();
  const actorId = staff?.id;
  const lifecycle = useRef<AbortController | null>(null);
  const renderScope = useRef({ actorId, floorId: selectedFloorId });
  renderScope.current = { actorId, floorId: selectedFloorId };
  const pendingSave = useRef<{ rollback: () => void } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    setUploadingKind(null);
    setSaving(false);
    return () => {
      controller.abort();
      if (renderScope.current.actorId === actorId && renderScope.current.floorId === selectedFloorId) {
        pendingSave.current?.rollback();
      }
      pendingSave.current = null;
    };
  }, [visible, productId, embeddedVariantSku, selectedFloorId, actorId]);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [brands, setBrands] = useState<LookupItem[]>([]);
  const [categories, setCategories] = useState<LookupItem[]>([]);
  const [original, setOriginal] = useState<EditableProduct | null>(null);
  const [form, setForm] = useState<EditableProduct | null>(null);
  const [includesEmbeddedVariants, setIncludesEmbeddedVariants] = useState(false);
  const deleteSelectedVariant = deletesVariant && !includesEmbeddedVariants;
  const [uploadingKind, setUploadingKind] = useState<"dimension" | "seat_cover" | null>(null);
  const productDeletion = useDeletionConfirmation(
    JSON.stringify([visible, actorId, selectedFloorId, productId, embeddedVariantSku]),
    "confirm-delete-edited-product", () => onDelete?.() ?? Promise.resolve(false),
    !onDelete || saving || !!uploadingKind || !!deleteBlocked, deleteError,
  );

  useEffect(() => { if (visible) setTab(embeddedVariantSku ? "Pricing" : initialTab); }, [visible, embeddedVariantSku, initialTab]);

  useEffect(() => {
    if (!visible || !productId) { setForm(null); setOriginal(null); return; }
    const controller = lifecycle.current!;
    setForm(null);
    setOriginal(null);
    setLoading(true);
    (async () => {
      try {
        const [prod, b, c] = await Promise.all([
          api.get<Record<string, any>>(`/products/${productId}`, { signal: controller.signal, floorId: selectedFloorId }),
          api.get<LookupItem[]>("/brands", { signal: controller.signal, floorId: selectedFloorId }),
          api.get<LookupItem[]>("/categories", { signal: controller.signal, floorId: selectedFloorId }),
        ]);
        if (controller.signal.aborted) return;
        const variant = embeddedVariantSku
          ? prod.variants?.find((entry: Record<string, unknown>) => entry.sku === embeddedVariantSku)
          : null;
        if (embeddedVariantSku && !variant) throw new Error("This variant is no longer available");
        setIncludesEmbeddedVariants(isTile && !embeddedVariantSku && !!prod.variants?.some(
          (entry: Record<string, unknown>) => entry.sku !== prod.sku && (!entry.id || entry.id === prod.id),
        ));
        const editable = editableProduct(variant ? { ...variant, id: productId } : prod);
        setOriginal(editable);
        setForm(editable);
        setBrands(b || []); setCategories(c || []);
      } catch (e: any) {
        if (!controller.signal.aborted) toast.error(e?.message || "Couldn't load product");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
  }, [visible, productId, embeddedVariantSku, isTile, selectedFloorId, actorId]);

  const dirty = useMemo(() => {
    if (!original || !form) return {} as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    (Object.keys(form) as (keyof EditableProduct)[]).forEach((k) => {
      if (k === "id" || k === "needsPricing") return;
      if (k === "price" && String(form.price).trim() && Number(form.price) === Number(original.price)) return;
      if (JSON.stringify(form[k]) !== JSON.stringify(original[k])) out[k] = form[k];
    });
    if ("concealed_sku" in out || "concealed_name" in out || "concealed_price" in out) {
      const sku = form.concealed_sku.trim();
      out.concealed_part = sku ? { sku, name: form.concealed_name.trim() || null, unit_price: form.concealed_price || null, qty: 1 } : null;
      out.must_buy_concealed = Boolean(sku); out.concealed_sku = sku || null;
      delete out.concealed_name; delete out.concealed_price;
    }
    return out;
  }, [original, form]);
  const hasChanges = Object.keys(dirty).length > 0;

  const save = async () => {
    if (!visible || !productId || !form || !original || form.id !== productId
        || !hasChanges || pendingSave.current || uploadingKind || productDeletion.deleting) return;
    const body = { ...dirty };
    if (original.needsPricing && ("price_unit" in body || "price" in body || "mrp" in body)) {
      if (!form.price_unit || Number(form.price) <= 0) {
        toast.error("Enter the verified selling rate and choose its pricing unit.");
        return;
      }
      body.price_unit = form.price_unit;
    }
    if (isTile && ("price_unit" in body || "price" in body)) {
      const rate = String(form.price).trim();
      if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(rate) || !Number.isFinite(Number(rate))) {
        toast.error("Enter a valid selling rate before saving the pricing unit.");
        return;
      }
      body.price = Number(rate);
    }
    const controller = lifecycle.current!;
    const submitted = form;
    const before = original;
    const preview = Object.fromEntries(Object.entries(dirty).filter(([key]) => PREVIEW_FIELDS.has(key)));
    const rollback = Object.fromEntries(Object.keys(preview).map(key => [key, before[key as keyof EditableProduct]]));
    const pending = { rollback: () => {
      if (Object.keys(preview).length) onSaved?.({ id: productId, ...rollback });
    } };
    pendingSave.current = pending;
    setSaving(true);
    setOriginal(submitted);
    if (Object.keys(preview).length) onSaved?.({ id: productId, ...preview });
    try {
      const variantPath = embeddedVariantSku ? `/variants?sku=${encodeURIComponent(embeddedVariantSku)}` : "";
      const updated = await api.patch<Record<string, unknown>>(
        `/products/${encodeURIComponent(productId)}${variantPath}`, body, { floorId: selectedFloorId },
      );
      if (controller.signal.aborted || pendingSave.current !== pending) return;
      if (embeddedVariantSku && updated.sku !== embeddedVariantSku) throw new Error("Could not confirm the selected variant was saved");
      const accepted = editableProduct(embeddedVariantSku ? { ...updated, id: productId } : updated);
      if ("price_unit" in body && accepted.price_unit !== body.price_unit) throw new Error("Could not confirm the pricing unit was saved");
      setOriginal(accepted);
      setForm(current => {
        if (!current) return current;
        const reconciled = { ...current };
        for (const key of Object.keys(accepted) as (keyof EditableProduct)[]) {
          if (JSON.stringify(current[key]) === JSON.stringify(submitted[key])) {
            Object.assign(reconciled, { [key]: accepted[key] });
          }
        }
        return reconciled;
      });
      onSaved?.(updated.price_status === "known" ? { ...updated, price_unknown: false } : updated);
      toast.success("Product updated everywhere it's shown");
    } catch (e: any) {
      if (controller.signal.aborted || pendingSave.current !== pending) return;
      pending.rollback();
      setOriginal(before);
      toast.error(`${e?.message || "Couldn't save changes"}. Product details restored. Your edits are still here.`);
    } finally {
      if (pendingSave.current === pending) {
        pendingSave.current = null;
        setSaving(false);
      }
    }
  };

  const set = <K extends keyof EditableProduct>(k: K, v: EditableProduct[K]) =>
    setForm((cur) => (cur ? { ...cur, [k]: v } : cur));

  const brandName = brands.find((b) => b.id === form?.brand_id)?.name || "Select brand";
  const categoryName = categories.find((c) => c.id === form?.category_id)?.name || "Select category";
  const addDiagramPhoto = async (kind: "dimension" | "seat_cover") => {
    if (!productId || !form || pendingSave.current) return;
    const controller = lifecycle.current;
    // Image-only selection uses the system picker without broad library access.
    const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1, allowsEditing: false });
    if (controller?.signal.aborted || result.canceled || !result.assets?.[0]) return;
    const asset = result.assets[0];
    setUploadingKind(kind);
    try {
      const formData = new FormData();
      await appendImageUpload(formData, asset);
      if (controller?.signal.aborted) return;
      const updated = await api.upload<Record<string, any>>(`/products/${productId}/diagram-media?kind=${kind}`, formData, { signal: controller?.signal });
      if (controller?.signal.aborted) return;
      const fields = {
        dimension_image_urls: updated.dimension_image_urls || [],
        seat_cover_image_urls: updated.seat_cover_image_urls || [],
      };
      setForm((current) => current ? { ...current, ...fields } : current);
      setOriginal((current) => current ? { ...current, ...fields } : current);
      onSaved?.(updated);
      toast.success(kind === "dimension" ? "Dimension photo added" : "Seat-cover photo added");
    } catch (error: any) {
      if (!controller?.signal.aborted && error?.name !== "AbortError") toast.error(error?.message || "Couldn't upload photo");
    } finally { if (!controller?.signal.aborted) setUploadingKind(null); }
  };

  return (
    <>
    <Sheet
      visible={visible}
      onClose={() => { if (!productDeletion.deleting) onClose(); }}
      title={embeddedVariantSku ? "Edit product variant" : "Edit product"}
      subtitle={form?.name}
      variant="drawer"
      width={640}
      testID="product-editor"
      footer={tab !== "Media" ? (
        <>
          <Button label="Cancel" variant="secondary" disabled={productDeletion.deleting} onPress={onClose} size="md" testID="product-editor-cancel" />
          <View style={{ flex: 1 }} />
          <Button
            label={saving ? "Saving changes…" : hasChanges ? "Save changes" : "Saved"} onPress={save} loading={saving}
            disabled={!hasChanges || saving || !!uploadingKind || productDeletion.deleting} size="md" testID="product-editor-save"
          />
        </>
      ) : undefined}
    >
      <View style={styles.tabs} accessibilityRole="tablist">
        {(embeddedVariantSku ? ["Pricing"] as const : TABS).map((t) => (
          <Pressable
            key={t} onPress={() => setTab(t)}
            style={[styles.tab, tab === t && styles.tabActive]}
            accessibilityRole="tab"
            accessibilityLabel={`${t} tab`}
            accessibilityState={{ selected: tab === t }}
            testID={`product-editor-tab-${t.toLowerCase()}`}
          >
            <Text style={[styles.tabLabel, tab === t && styles.tabLabelActive]}>{t}</Text>
          </Pressable>
        ))}
      </View>

      {loading ? (
        <View style={{ padding: spacing.xxl, alignItems: "center" }}>
          <ActivityIndicator color={colors.brand} />
        </View>
      ) : !form ? (
        <Text style={[type.body, { padding: spacing.lg }]}>Could not load this product.</Text>
      ) : tab === "Media" ? (
        <ScrollView contentContainerStyle={{ gap: spacing.lg, paddingBottom: spacing.xl }}>
            <View style={{ padding: spacing.lg, gap: spacing.md }} testID="diagram-media-editor">
              <Text style={type.label}>Specification photos · {form.sku}</Text>
              <Text style={type.caption}>Upload a custom dimension diagram for this product code. Diagrams appear beside product images when included in a quotation PDF.</Text>
              {([
                { key: "dimension_image_urls", kind: "dimension", title: "Dimension diagrams" },
                { key: "seat_cover_image_urls", kind: "seat_cover", title: "Seat-cover photos" },
              ] as const).map((group) => (
                <View key={group.key} style={{ gap: spacing.sm }}>
                  <Text style={type.label}>{group.title}</Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
                    {form[group.key].map((url, index) => (
                      <View key={`${url}-${index}`} style={{ width: 130, gap: 4 }}>
                        <ProductImage source={url} style={{ width: 130, height: 110 }} contentFit="contain" fallbackLabel={form.sku} />
                        <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${group.title.toLowerCase()} photo ${index + 1}`}
                          onPress={() => set(group.key, form[group.key].filter((_, i) => i !== index))}
                          testID={`diagram-remove-${group.kind}-${index}`}>
                          <Text style={{ color: colors.error, fontSize: 12 }}>Remove</Text>
                        </Pressable>
                      </View>
                    ))}
                  </View>
                  <Button label={`Add ${group.kind === "dimension" ? "dimension diagram" : "seat-cover photo"}`}
                    onPress={() => addDiagramPhoto(group.kind)} loading={uploadingKind === group.kind}
                    disabled={!!uploadingKind} testID={`diagram-add-${group.kind}`} />
                </View>
              ))}
              {hasChanges ? <Button label="Save photo removals" onPress={save} loading={saving} testID="diagram-save-media" /> : null}
            </View>
          <ProductImageManagerBody productId={form.id} onChanged={() => {
            const controller = lifecycle.current;
            void api.get<Record<string, unknown>>(`/products/${form.id}`, { signal: controller?.signal }).then(updated => {
              if (!controller?.signal.aborted) onSaved?.(updated);
            }).catch(error => { if (!controller?.signal.aborted) toast.error(error?.message || "Could not refresh product images"); });
          }} />
        </ScrollView>
      ) : (
        <ScrollView contentContainerStyle={{ padding: spacing.lg, gap: spacing.md }} keyboardShouldPersistTaps="handled">
          {tab === "General" ? (
            <>
              <TextField label="Product name" value={form.name} onChangeText={(v) => set("name", v)} testID="edit-name" />
              <TextField label="SKU" value={form.sku} onChangeText={(v) => set("sku", v)} testID="edit-sku" autoCapitalize="characters" />
              <View style={{ gap: 6 }}>
                <Text style={type.label}>Brand</Text>
                <Dropdown
                  label={brandName} variant="secondary" testID="edit-brand"
                  items={brands.map((b) => ({ label: b.name, onPress: () => set("brand_id", b.id) }))}
                />
              </View>
              <View style={{ gap: 6 }}>
                <Text style={type.label}>Category</Text>
                <Dropdown
                  label={categoryName} variant="secondary" testID="edit-category"
                  items={categories.map((c) => ({ label: c.name, onPress: () => set("category_id", c.id) }))}
                />
              </View>
              <TextField label="Family" value={form.family_name} onChangeText={(v) => set("family_name", v)} testID="edit-family" />
              {isTile ? <TextField label="Size" value={form.size} onChangeText={(v) => set("size", v)} testID="edit-size" /> : null}
              <View style={{ flexDirection: isPhone ? "column" : "row", gap: spacing.md }}>
                <View style={{ flex: 1 }}>
                  <TextField label="Finish" value={form.finish} onChangeText={(v) => set("finish", v)} testID="edit-finish" />
                </View>
                <View style={{ flex: 1 }}>
                  <TextField label="Color variant name" value={form.variant_label} onChangeText={(v) => set("variant_label", v)} testID="edit-variant-label" />
                  <TextField label="Colour" value={form.colour} onChangeText={(v) => set("colour", v)} testID="edit-colour" />
                </View>
              </View>
              <TextField
                label="Description" value={form.description} onChangeText={(v) => set("description", v)}
                multiline numberOfLines={4} style={{ minHeight: 90, textAlignVertical: "top" }} testID="edit-description"
              />
              <View style={{ gap: spacing.sm, padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.surfaceSecondary }}>
                <Text style={type.label}>Default concealed part</Text>
                <Text style={type.caption}>Automatically added in new quotations. Replace or clear it here at any time.</Text>
                <TextField label="Concealed SKU" value={form.concealed_sku} onChangeText={(v) => set("concealed_sku", v)} testID="edit-concealed-sku" autoCapitalize="characters" />
                <TextField label="Part name (optional)" value={form.concealed_name} onChangeText={(v) => set("concealed_name", v)} testID="edit-concealed-name" />
                <TextField label="Unit price (optional)" value={form.concealed_price ? String(form.concealed_price) : ""} keyboardType="decimal-pad" onChangeText={(v) => set("concealed_price", Number(v.replace(/[^0-9.]/g, "")) || 0)} testID="edit-concealed-price" />
              </View>
            </>
          ) : (
            <>
              {isTile ? <TilePricingUnitField value={form.price_unit} onChange={unit => set("price_unit", unit)}
                testID="edit-pricing-unit" disabled={saving || productDeletion.deleting} /> : null}
              {!embeddedVariantSku ? <TextField
                label="MRP (₹)" value={String(form.mrp)} keyboardType="decimal-pad" testID="edit-mrp"
                onChangeText={(v) => set("mrp", Number(v.replace(/[^0-9.]/g, "")) || 0)}
              /> : null}
              <TextField
                label={isTile ? "Selling rate (₹)" : "Offer price (₹)"}
                helper={form.needsPricing ? "Confirm the supplier rate and unit before quoting."
                  : isTile ? "Review the selling rate for the selected pricing unit." : "Leave equal to MRP for no discount."}
                value={String(form.price)}
                keyboardType="decimal-pad" testID="edit-price"
                onChangeText={(v) => set("price", isTile ? v : Number(v.replace(/[^0-9.]/g, "")) || 0)}
              />
              <View style={styles.currencyRow}>
                <Text style={type.label}>Currency</Text>
                <Text style={type.body}>₹ INR (fixed — Forge is single-currency)</Text>
              </View>
              <Text style={[type.caption, { marginTop: spacing.sm }]}>
                Quotations already sent to customers keep the prices they were created with —
                this only affects the catalog price used by quotations, purchases, and the
                customer portal from now on.
              </Text>
            </>
          )}
          {onDelete && original ? <View style={{ alignItems: "flex-start", marginTop: spacing.lg }}>
            <Button label={deleteSelectedVariant ? "Delete Variant" : "Delete Product"} variant="danger" icon="trash-2"
              disabled={saving || !!uploadingKind || !!deleteBlocked || productDeletion.deleting}
              onPress={() => productDeletion.prompt(undefined, includesEmbeddedVariants ? "Delete this product and its embedded variants?"
                : deleteSelectedVariant ? "Delete this variant?" : "Delete this product?",
                [original.name, original.sku, original.size, original.finish].filter(Boolean).join(" · "))}
              testID="edit-delete-product" />
          </View> : null}
        </ScrollView>
      )}
    </Sheet>
    {productDeletion.dialog}
    </>
  );
}

const styles = StyleSheet.create({
  tabs: {
    flexDirection: "row", gap: spacing.sm, paddingHorizontal: spacing.lg, paddingTop: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border,
  },
  tab: { paddingVertical: spacing.sm, paddingHorizontal: spacing.xs, borderBottomWidth: 2, borderBottomColor: "transparent" },
  tabActive: { borderBottomColor: colors.brand },
  tabLabel: { fontSize: 13, fontWeight: "600", color: colors.onSurfaceMuted },
  tabLabelActive: { color: colors.brand },
  currencyRow: {
    flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: spacing.xs,
    paddingVertical: spacing.sm, paddingHorizontal: spacing.md, borderRadius: radius.md,
    backgroundColor: colors.surfaceSecondary,
  },
});
