import { randomUUID } from "expo-crypto";
import { useRef, useState } from "react";
import { View } from "react-native";

import { api } from "@/src/api/client";
import { ChemicalFields, parseChemical, type ChemicalDraft } from "@/src/components/catalog/ChemicalFields";
import { TilePricingUnitField } from "@/src/components/catalog/TilePricingUnitField";
import { Button, TextField } from "@/src/components/ds";
import { toast } from "@/src/components/Toast";
import { spacing } from "@/src/theme/tokens";

export type TilePackagingDraft = { pcs_per_box: string; sqft_per_box: string };

const blankPackaging: TilePackagingDraft = { pcs_per_box: "", sqft_per_box: "" };
const decimal = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

export function editableTilePackaging(specs: Record<string, unknown> | undefined): TilePackagingDraft {
  return {
    pcs_per_box: String(specs?.pcs_per_box ?? specs?.pcs_box ?? specs?.box_pieces ?? specs?.pcs ?? ""),
    sqft_per_box: String(specs?.sqft_per_box ?? specs?.box_sqft ?? ""),
  };
}

export function parseTilePackaging(draft: TilePackagingDraft, unit: string) {
  const pieces = draft.pcs_per_box.trim();
  const coverage = draft.sqft_per_box.trim();
  if ((pieces && (!/^\d+$/.test(pieces) || Number(pieces) > 99999999 || Number(pieces) < 1))
      || (coverage && (!decimal.test(coverage) || !Number.isFinite(Number(coverage)) || Number(coverage) <= 0))) {
    throw new Error("Enter valid box measurements.");
  }
  if (unit === "box" && !pieces) throw new Error("Enter pieces per box for a per-box rate.");
  return { pcs_per_box: pieces ? Number(pieces) : null, sqft_per_box: coverage ? Number(coverage) : null };
}

export function TilePackagingFields({ value, onChange }: { value: TilePackagingDraft; onChange: (value: TilePackagingDraft) => void }) {
  return <View style={{ gap: spacing.md }}>
    <TextField label="Pieces per box" value={value.pcs_per_box} keyboardType="number-pad" testID="edit-pcs-per-box"
      onChangeText={pcs_per_box => onChange({ ...value, pcs_per_box })} />
    <TextField label="Square feet per box" value={value.sqft_per_box} keyboardType="decimal-pad" testID="edit-sqft-per-box"
      onChangeText={sqft_per_box => onChange({ ...value, sqft_per_box })} />
  </View>;
}

export function TileVariantForm({ productId, floorId, lifecycle, chemicalDraft, onCreated, onCancel, onBusy }: {
  productId: string; floorId: string; lifecycle: AbortSignal;
  chemicalDraft?: ChemicalDraft;
  onCreated: (id: string) => void; onCancel: () => void; onBusy: (busy: boolean) => void;
}) {
  const [form, setForm] = useState({ sku: "", size: "", finish: "", price: "", mrp: "", price_unit: "" });
  const [packaging, setPackaging] = useState(blankPackaging);
  const [chemicalPackage, setChemicalPackage] = useState(chemicalDraft);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const intent = useRef<{ fingerprint: string; requestId: string } | null>(null);
  const set = (field: keyof typeof form, value: string) => setForm(current => ({ ...current, [field]: value }));
  const save = async () => {
    if (pending.current || lifecycle.aborted) return;
    const { sku, size, finish, price, mrp, price_unit } = form;
    if (!chemicalPackage && (!size.trim() || !finish.trim() || !price_unit) || !decimal.test(price.trim())
        || !Number.isFinite(Number(price)) || (mrp.trim() && (!decimal.test(mrp.trim()) || !Number.isFinite(Number(mrp))))) {
      toast.error(chemicalPackage ? "Enter a valid base rate and MRP." : "Enter a size, finish, pricing unit and valid selling rate.");
      return;
    }
    try {
      const tile_packaging = parseTilePackaging(packaging, price_unit);
      if (price_unit === "sqft" && Boolean(tile_packaging.pcs_per_box) !== Boolean(tile_packaging.sqft_per_box)) {
        throw new Error("Enter both box measurements to quote square-foot rates by the box.");
      }
      const body = {
        sku: sku.trim(), price: Number(price), mrp: mrp.trim() ? Number(mrp) : null,
        ...(chemicalPackage ? { chemical_packaging: parseChemical(chemicalPackage) }
          : { size: size.trim(), finish: finish.trim(), price_unit, tile_packaging }),
      };
      const fingerprint = JSON.stringify(body);
      if (intent.current?.fingerprint !== fingerprint) intent.current = { fingerprint, requestId: randomUUID() };
      pending.current = true;
      setBusy(true);
      onBusy(true);
      const variant = await api.post<{ id: string }>(
        `/products/${encodeURIComponent(productId)}/variants`, { ...body, request_id: intent.current.requestId }, { floorId, signal: lifecycle },
      );
      if (!lifecycle.aborted) onCreated(variant.id);
    } catch (error: any) {
      if (!lifecycle.aborted) toast.error(error?.detail || error?.message || "Couldn't add this variant.");
    } finally {
      pending.current = false;
      if (!lifecycle.aborted) {
        setBusy(false);
        onBusy(false);
      }
    }
  };
  return <View style={{ gap: spacing.md }}>
    <TextField label="SKU (optional)" helper="Leave blank to generate an internal SKU." value={form.sku} maxLength={200}
      onChangeText={value => set("sku", value)} testID="tile-variant-sku" />
    {chemicalPackage ? null : <>
      <TextField label="Size" value={form.size} maxLength={120} onChangeText={value => set("size", value)} testID="tile-variant-size" />
      <TextField label="Finish" value={form.finish} maxLength={120} onChangeText={value => set("finish", value)} testID="tile-variant-finish" />
      <TilePricingUnitField value={form.price_unit} onChange={value => set("price_unit", value)} testID="tile-variant-unit" disabled={busy} />
    </>}
    <TextField label={chemicalPackage ? "Base rate per package (₹)" : "Selling rate (₹)"} value={form.price} keyboardType="decimal-pad" onChangeText={value => set("price", value)} testID="tile-variant-price" />
    <TextField label="MRP (₹, optional)" value={form.mrp} keyboardType="decimal-pad" onChangeText={value => set("mrp", value)} testID="tile-variant-mrp" />
    {chemicalPackage ? <ChemicalFields value={chemicalPackage} onChange={setChemicalPackage} />
      : <TilePackagingFields value={packaging} onChange={setPackaging} />}
    <View style={{ flexDirection: "row", gap: spacing.sm }}>
      <Button label="Cancel" onPress={onCancel} variant="secondary" disabled={busy} />
      <Button label="Save variant" onPress={save} loading={busy} testID="tile-variant-save" />
    </View>
  </View>;
}
