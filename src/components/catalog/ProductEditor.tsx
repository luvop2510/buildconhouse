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
import { useActionAccess } from "@/src/hooks/use-permissions";
import { useAuth } from "@/src/state/auth";
import { CHEMICAL_CATEGORY, ChemicalFields, editableChemical, isTileChemical, parseChemical, type ChemicalDraft } from "@/src/components/catalog/ChemicalFields";
import { ProductImageManagerBody } from "@/src/components/catalog/ProductImageManager";
import { editableTilePricingUnit, TilePricingUnitField } from "@/src/components/catalog/TilePricingUnitField";
import { editableTilePackaging, parseTilePackaging, TilePackagingFields, TileVariantForm, type TilePackagingDraft } from "@/src/components/catalog/TileVariantForm";
import { ProductImage } from "@/src/components/ProductImage";
import { toast } from "@/src/components/Toast";
import { useDeletionConfirmation } from "@/src/components/useDeletionConfirmation";
import { Button, Dropdown, Sheet, TextField } from "@/src/components/ds";
import { TILES_FLOOR_ID } from "@/src/constants/floors";
import { clearCatalogCache } from "@/src/services/catalogService";
import { colors, radius, spacing, type } from "@/src/theme/tokens";
import { useBp } from "@/src/design/responsive";
import { appendImageUpload } from "@/src/utils/appendImageUpload";

type LookupItem = { id: string; name: string };
type VariantOption = { id?: string | null; sku: string; size?: string | null; finish?: string | null; variant_label?: string | null };

type EditableProduct = {
  id: string; name: string; sku: string; brand_id: string; category_id: string;
  family_name: string; finish: string; colour: string; variant_label: string;
  description: string; size: string; mrp: string; price: number | string; price_unit: string;
  needsPricing: boolean; isChemical: boolean;
  tile_packaging: TilePackagingDraft;
  chemical_packaging: ChemicalDraft;
  dimension_image_urls: string[]; seat_cover_image_urls: string[];
  concealed_sku: string; concealed_name: string; concealed_price: number;
};

function editableProduct(prod: Record<string, any>): EditableProduct {
  const needsPricing = prod.price_status === "unspecified" && prod.specs?.needs_pricing === true;
  return {
    id: prod.id, name: prod.name || "", sku: prod.sku || "",
    brand_id: prod.brand_id || "", category_id: prod.category_id || "",
    variant_label: prod.variant_label || "", family_name: prod.family_name || "", finish: prod.finish || "", colour: prod.colour || "",
    description: prod.description || "", size: prod.size || "", mrp: String(prod.mrp ?? ""),
    price: needsPricing ? "" : Number(prod.price) || 0,
    price_unit: needsPricing ? "" : editableTilePricingUnit(prod.specs),
    tile_packaging: editableTilePackaging(prod.specs),
    chemical_packaging: editableChemical(prod.specs),
    isChemical: isTileChemical(prod.specs),
    needsPricing,
    dimension_image_urls: prod.dimension_image_urls || [],
    seat_cover_image_urls: prod.seat_cover_image_urls || [],
    concealed_sku: prod.concealed_part?.sku || prod.concealed_sku || "", concealed_name: prod.concealed_part?.name || "", concealed_price: Number(prod.concealed_part?.unit_price) || 0,
  };
}

const PREVIEW_FIELDS = new Set(["name", "sku", "description", "finish", "colour", "variant_label", "family_name"]);

const TABS = ["General", "Pricing", "Media"] as const;
type Tab = (typeof TABS)[number] | "Variants";

export function ProductEditor({
  productId, visible, onClose, onSaved, onVariantsChanged, initialTab = "General", embeddedVariantSku, onDelete, deletesVariant, deleteError, deleteBlocked,
}: {
  productId: string | null;
  visible: boolean;
  onClose: () => void;
  /** Updates the matching product's display for metadata previews, rollback,
   * and confirmed server responses. Price/media updates require confirmation. */
  onSaved?: (updated: Record<string, unknown>) => void;
  onVariantsChanged?: () => void;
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
  const hasCatalogueAdd = useActionAccess("catalogue_products_add", "create", false);
  const hasCatalogueEdit = useActionAccess("catalogue_products_edit", "update", false);
  const hasCatalogueImages = useActionAccess("catalogue_images", "update", false);
  const hasStandardMedia = useActionAccess("catalog", "update", !!staff && ["owner", "admin", "manager", "accounts", "purchase"].includes(staff.role));
  const canAddVariant = isTile && hasCatalogueAdd && hasCatalogueEdit;
  const canUpload = !isTile || hasStandardMedia || hasCatalogueImages;
  const scope = JSON.stringify([visible, actorId, selectedFloorId, productId, embeddedVariantSku]);
  const [selection, setSelection] = useState<{ scope: string; id: string; sku?: string; tab: Tab } | null>(null);
  const target = selection?.scope === scope ? selection : null;
  const editId = target?.id ?? productId;
  const variantSku = target ? target.sku : embeddedVariantSku;
  const [variantOptions, setVariantOptions] = useState<VariantOption[]>([]);
  const [addingVariant, setAddingVariant] = useState(false);
  const [creatingVariant, setCreatingVariant] = useState(false);
  const notifyVariantChange = () => { clearCatalogCache(); onVariantsChanged?.(); };
  const lifecycle = useRef<AbortController | null>(null);
  const renderScope = useRef({ actorId, floorId: selectedFloorId });
  renderScope.current = { actorId, floorId: selectedFloorId };
  const pendingSave = useRef<{ rollback: () => void } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    setUploadingKind(null);
    setSaving(false);
    setAddingVariant(false);
    setCreatingVariant(false);
    return () => {
      controller.abort();
      if (renderScope.current.actorId === actorId && renderScope.current.floorId === selectedFloorId) {
        pendingSave.current?.rollback();
      }
      pendingSave.current = null;
    };
  }, [actorId, selectedFloorId, scope, editId, variantSku]);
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
    !onDelete || !!target || saving || !!uploadingKind || !!deleteBlocked, deleteError,
  );

  useEffect(() => { if (visible) setTab(target?.tab ?? (variantSku ? "Pricing" : initialTab)); }, [visible, target, variantSku, initialTab]);
  useEffect(() => { if (!visible) setSelection(null); }, [visible]);

  useEffect(() => {
    if (!visible || !editId) { setForm(null); setOriginal(null); return; }
    const controller = lifecycle.current!;
    setForm(null);
    setOriginal(null);
    setLoading(true);
    (async () => {
      try {
        const [prod, b, c] = await Promise.all([
          api.get<Record<string, any>>(`/products/${editId}`, { signal: controller.signal, floorId: selectedFloorId }),
          api.get<LookupItem[]>("/brands", { signal: controller.signal, floorId: selectedFloorId }),
          api.get<LookupItem[]>("/categories", { signal: controller.signal, floorId: selectedFloorId }),
        ]);
        if (controller.signal.aborted) return;
        const variant = variantSku
          ? prod.variants?.find((entry: VariantOption) => entry.sku === variantSku)
          : null;
        if (variantSku && !variant) throw new Error("This variant is no longer available");
        setIncludesEmbeddedVariants(isTile && !variantSku && !!prod.variants?.some(
          (entry: Record<string, unknown>) => entry.sku !== prod.sku && (!entry.id || entry.id === prod.id),
        ));
        const editable = editableProduct(variant ? { ...variant, id: editId } : prod);
        setVariantOptions(isTile ? [prod, ...(prod.variants || [])
          .filter((entry: VariantOption) => entry.sku !== prod.sku)
          .map((entry: VariantOption) => entry.id === prod.id ? { ...entry, id: null } : entry)] : []);
        setOriginal(editable);
        setForm(editable);
        setBrands(b || []); setCategories(c || []);
      } catch (e: any) {
        if (!controller.signal.aborted) toast.error(e?.message || "Couldn't load product");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
  }, [scope, editId, variantSku, isTile, selectedFloorId, visible]);

  const dirty = useMemo(() => {
    if (!original || !form) return {} as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    (Object.keys(form) as (keyof EditableProduct)[]).forEach((k) => {
      if (k === "id" || k === "needsPricing" || k === "isChemical") return;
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
    if (!visible || !editId || !form || !original || form.id !== editId
        || !hasChanges || pendingSave.current || uploadingKind || productDeletion.deleting) return;
    const body = { ...dirty };
    if ("mrp" in body) {
      const mrp = form.mrp.trim();
      if (mrp && (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(mrp) || !Number.isFinite(Number(mrp)))) {
        toast.error("Enter a valid MRP.");
        return;
      }
      if (mrp) body.mrp = Number(mrp);
      else { delete body.mrp; body.clear_mrp = true; }
    }
    if (original.needsPricing && !form.isChemical && ("price_unit" in body || "price" in body || "mrp" in body)) {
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
    if ("chemical_packaging" in body) {
      try { body.chemical_packaging = parseChemical(form.chemical_packaging); }
      catch (error) { toast.error(error instanceof Error ? error.message : "Check the package details."); return; }
    }
    if ("tile_packaging" in body) {
      try {
        body.tile_packaging = parseTilePackaging(form.tile_packaging, form.price_unit);
      } catch (error: any) {
        toast.error(error.message);
        return;
      }
    } else if (isTile && "price_unit" in body && form.price_unit === "box") {
      try { parseTilePackaging(form.tile_packaging, form.price_unit); }
      catch (error: any) { toast.error(error.message); return; }
    }
    const controller = lifecycle.current!;
    const submitted = form;
    const before = original;
    const preview = target || variantSku ? {} : Object.fromEntries(Object.entries(dirty).filter(([key]) =>
      PREVIEW_FIELDS.has(key) && (!isGrohe || !["finish", "colour", "variant_label"].includes(key))));
    const rollback = Object.fromEntries(Object.keys(preview).map(key => [key, before[key as keyof EditableProduct]]));
    const pending = { rollback: () => {
      if (Object.keys(preview).length) onSaved?.({ id: editId, ...rollback });
    } };
    pendingSave.current = pending;
    setSaving(true);
    setOriginal(submitted);
    if (Object.keys(preview).length) onSaved?.({ id: editId, ...preview });
    try {
      const variantPath = variantSku ? `/variants?sku=${encodeURIComponent(variantSku)}` : "";
      const updated = await api.patch<Record<string, unknown>>(
        `/products/${encodeURIComponent(editId)}${variantPath}`, body, { floorId: selectedFloorId },
      );
      if (controller.signal.aborted || pendingSave.current !== pending) return;
      if (variantSku && updated.sku !== variantSku) throw new Error("Could not confirm the selected variant was saved");
      const accepted = editableProduct(variantSku ? { ...updated, id: editId } : updated);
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
      if (!target) onSaved?.(updated.price_status === "known" ? { ...updated, price_unknown: false } : updated);
      if (isTile) {
        setVariantOptions(options => options.map(option => option.sku === before.sku ? {
          ...option, sku: accepted.sku, size: accepted.size, finish: accepted.finish, variant_label: accepted.variant_label,
        } : option));
        notifyVariantChange();
      }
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
  const isGrohe = selectedFloorId === "first-floor" && brandName.trim().toLowerCase() === "grohe";
  const categoryName = categories.find((c) => c.id === form?.category_id)?.name || "Select category";
  const addDiagramPhoto = async (kind: "dimension" | "seat_cover") => {
    if (!editId || !form || pendingSave.current) return;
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
      const updated = await api.upload<Record<string, any>>(`/products/${editId}/diagram-media?kind=${kind}`, formData, { signal: controller?.signal });
      if (controller?.signal.aborted) return;
      const fields = {
        dimension_image_urls: updated.dimension_image_urls || [],
        seat_cover_image_urls: updated.seat_cover_image_urls || [],
      };
      setForm((current) => current ? { ...current, ...fields } : current);
      setOriginal((current) => current ? { ...current, ...fields } : current);
      if (!target) onSaved?.(updated);
      if (isTile) notifyVariantChange();
      toast.success(kind === "dimension" ? "Dimension photo added" : "Seat-cover photo added");
    } catch (error: any) {
      if (!controller?.signal.aborted && error?.name !== "AbortError") toast.error(error?.message || "Couldn't upload photo");
    } finally { if (!controller?.signal.aborted) setUploadingKind(null); }
  };

  return (
    <>
    <Sheet
      visible={visible}
      onClose={() => { if (!productDeletion.deleting && !creatingVariant) onClose(); }}
      title={variantSku || target ? "Edit product variant" : "Edit product"}
      subtitle={form?.name}
      variant="drawer"
      width={640}
      testID="product-editor"
      footer={tab === "General" || tab === "Pricing" ? (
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
        {(isTile ? variantSku || !canUpload ? ["General", "Pricing", "Variants"] as const
          : [...TABS, "Variants"] as const : TABS).map((t) => (
          <Pressable
            key={t} onPress={() => setTab(t)} disabled={creatingVariant}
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
      ) : tab === "Variants" && isTile ? (
        <ScrollView contentContainerStyle={{ padding: spacing.lg, gap: spacing.md }} keyboardShouldPersistTaps="handled">
          {addingVariant && productId && selectedFloorId && lifecycle.current ? (
            <TileVariantForm productId={productId} floorId={selectedFloorId} lifecycle={lifecycle.current.signal}
              chemicalDraft={form.isChemical ? form.chemical_packaging : undefined}
              onCancel={() => setAddingVariant(false)} onBusy={setCreatingVariant}
              onCreated={id => {
                setAddingVariant(false);
                setSelection({ scope, id, tab: canUpload ? "Media" : "General" });
                notifyVariantChange();
                toast.success("Variant added");
              }} />
          ) : (
            <>
              {hasChanges ? <Text style={type.caption}>Save your changes before switching variants.</Text> : null}
              {variantOptions.map(option => {
                const label = [option.size, option.finish || option.variant_label, option.sku].filter(Boolean).join(" · ");
                const selected = option.sku === original?.sku;
                return <Button key={option.sku} label={label} variant={selected ? "primary" : "secondary"}
                  disabled={selected || hasChanges || saving}
                  onPress={() => setSelection({ scope, id: option.id || editId!, sku: option.id ? undefined : option.sku, tab: "General" })}
                  testID={`edit-tile-variant-${option.sku}`} />;
              })}
              {canAddVariant ? <Button label="Add variant" icon="plus" onPress={() => setAddingVariant(true)}
                disabled={hasChanges || saving} testID="tile-variant-add" /> : null}
            </>
          )}
        </ScrollView>
      ) : tab === "Media" && !variantSku && canUpload ? (
        <ScrollView contentContainerStyle={{ gap: spacing.lg, paddingBottom: spacing.xl }}>
            {!isTile || hasStandardMedia ? <View style={{ padding: spacing.lg, gap: spacing.md }} testID="diagram-media-editor">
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
            </View> : null}
          <ProductImageManagerBody productId={form.id} allowManage={!isTile || hasStandardMedia} onChanged={() => {
            const controller = lifecycle.current;
            void api.get<Record<string, unknown>>(`/products/${form.id}`, { signal: controller?.signal, floorId: selectedFloorId }).then(updated => {
              if (controller?.signal.aborted) return;
              if (!target) onSaved?.(updated);
              if (isTile) notifyVariantChange();
            }).catch(error => { if (!controller?.signal.aborted) toast.error(error?.message || "Could not refresh product images"); });
          }} />
        </ScrollView>
      ) : (
        <ScrollView contentContainerStyle={{ padding: spacing.lg, gap: spacing.md }} keyboardShouldPersistTaps="handled">
          {tab === "General" ? (
            variantSku ? (
              <>
                {!form.isChemical ? <>
                  <TextField label="Size" value={form.size} onChangeText={v => set("size", v)} testID="edit-size" />
                  <TextField label="Finish" value={form.finish} onChangeText={v => set("finish", v)} testID="edit-finish" />
                </> : null}
              </>
            ) : (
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
                  items={categories.filter(c => (c.name.toUpperCase() === CHEMICAL_CATEGORY) === form.isChemical)
                    .map((c) => ({ label: c.name, onPress: () => set("category_id", c.id) }))}
                />
              </View>
              <TextField label="Family" value={form.family_name} onChangeText={(v) => set("family_name", v)} testID="edit-family" />
              {isTile && !form.isChemical ? <TextField label="Size" value={form.size} onChangeText={(v) => set("size", v)} testID="edit-size" /> : null}
              {!form.isChemical ? <View style={{ flexDirection: isPhone ? "column" : "row", gap: spacing.md }}>
                <View style={{ flex: 1 }}>
                  <TextField label={isGrohe ? "Finish name" : "Finish"} value={form.finish} onChangeText={(v) => set("finish", v)} testID="edit-finish" />
                </View>
                <View style={{ flex: 1 }}>
                  <TextField label="Color variant name" value={form.variant_label} onChangeText={(v) => set("variant_label", v)} testID="edit-variant-label" />
                  <TextField label="Colour" value={form.colour} onChangeText={(v) => set("colour", v)} testID="edit-colour" />
                </View>
              </View> : null}
              <TextField
                label="Description" value={form.description} onChangeText={(v) => set("description", v)}
                multiline numberOfLines={4} style={{ minHeight: 90, textAlignVertical: "top" }} testID="edit-description"
              />
              {!form.isChemical ? <View style={{ gap: spacing.sm, padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.surfaceSecondary }}>
                <Text style={type.label}>Default concealed part</Text>
                <Text style={type.caption}>Automatically added in new quotations. Replace or clear it here at any time.</Text>
                <TextField label="Concealed SKU" value={form.concealed_sku} onChangeText={(v) => set("concealed_sku", v)} testID="edit-concealed-sku" autoCapitalize="characters" />
                <TextField label="Part name (optional)" value={form.concealed_name} onChangeText={(v) => set("concealed_name", v)} testID="edit-concealed-name" />
                <TextField label="Unit price (optional)" value={form.concealed_price ? String(form.concealed_price) : ""} keyboardType="decimal-pad" onChangeText={(v) => set("concealed_price", Number(v.replace(/[^0-9.]/g, "")) || 0)} testID="edit-concealed-price" />
              </View> : null}
            </>
            )
          ) : (
            <>
              {isTile && !form.isChemical ? <TilePricingUnitField value={form.price_unit} onChange={unit => set("price_unit", unit)}
                testID="edit-pricing-unit" disabled={saving || productDeletion.deleting} /> : null}
              <TextField
                label="MRP (₹)" value={form.mrp} keyboardType="decimal-pad" testID="edit-mrp"
                onChangeText={(v) => set("mrp", v)}
              />
              <TextField
                label={form.isChemical ? "Base rate per package (₹)" : isTile ? "Selling rate (₹)" : "Offer price (₹)"}
                helper={form.needsPricing ? "Confirm the supplier rate and unit before quoting."
                  : isTile ? "Review the selling rate for the selected pricing unit." : "Leave equal to MRP for no discount."}
                value={String(form.price)}
                keyboardType="decimal-pad" testID="edit-price"
                onChangeText={(v) => set("price", isTile ? v : Number(v.replace(/[^0-9.]/g, "")) || 0)}
              />
              {form.isChemical ? <ChemicalFields value={form.chemical_packaging} onChange={packaging => set("chemical_packaging", packaging)} />
                : isTile ? <TilePackagingFields value={form.tile_packaging} onChange={packaging => set("tile_packaging", packaging)} /> : null}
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
          {onDelete && original && !target ? <View style={{ alignItems: "flex-start", marginTop: spacing.lg }}>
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
