import { randomUUID } from "expo-crypto";
import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { api, ApiError } from "@/src/api/client";
import { Text } from "@/src/components/AppText";
import { BottomSheet } from "@/src/components/BottomSheet";
import { CustomerIdentityChoice } from "@/src/components/customer/CustomerIdentityChoice";
import { Alert, Button, SearchField, TextField } from "@/src/components/ds";
import { useActionAccess } from "@/src/hooks/use-permissions";
import { colors, radius, spacing, type } from "@/src/theme/tokens";
import { formatDepartmentPhone } from "@/src/utils/phone";
import type { Customer } from "../helpers/types";

export type QuotationCustomerAction = "copy" | "replace";
type PhoneMode = "keep" | "different";
type TargetMode = "existing" | "new";
type CustomerTarget = Customer & { floor_id?: string };
type QuotationSource = {
  id: string;
  floor_id?: string;
  customer_id?: string | null;
  phone_snapshot?: string | null;
  updated_at?: string;
};

const actionLabels = { copy: "Create new copy", replace: "Replace customer" };

export function ChangeQuotationCustomerSheet<T extends QuotationSource>({
  quotation, canCopy, canReplace, onClose, onComplete,
}: {
  quotation: T;
  canCopy: boolean;
  canReplace: boolean;
  onClose: () => void;
  onComplete: (result: T, action: QuotationCustomerAction) => void;
}) {
  const floorId = quotation.floor_id || "first-floor";
  const canCreateCustomer = useActionAccess("customers", "create");
  const [action, setAction] = useState<QuotationCustomerAction | null>(null);
  const [targetMode, setTargetMode] = useState<TargetMode>("existing");
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<{ term: string; rows: Customer[] } | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [selected, setSelected] = useState<CustomerTarget | null>(null);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [phoneMode, setPhoneMode] = useState<PhoneMode | null>(null);
  const [phone, setPhone] = useState("");
  const [checkingIdentity, setCheckingIdentity] = useState(false);
  const [reviewedIdentity, setReviewedIdentity] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<{ input: string; key: string } | null>(null);
  const submitting = useRef(false);
  const term = query.trim();
  const reviewPhone = phoneMode === "keep" ? quotation.phone_snapshot || "" : phone.trim();
  const identity = JSON.stringify([name.trim(), reviewPhone]);
  const isNew = targetMode === "new";
  const needsReview = isNew && reviewedIdentity !== identity;
  const canSubmit = Boolean((action === "copy" && canCopy || action === "replace" && canReplace) && quotation.updated_at && phoneMode
    && (phoneMode === "keep" || phone.trim()) && (isNew ? canCreateCustomer && name.trim() : selected));

  useEffect(() => {
    if (!action || isNew || selected || !term) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const path = `/customers?search=${encodeURIComponent(term)}&limit=20`;
      void api.get<Customer[]>(path, { floorId, cacheMs: 0, signal: controller.signal })
        .then(rows => {
          if (!controller.signal.aborted) setResult({ term, rows: rows.filter(customer => customer.id !== quotation.customer_id) });
        }).catch(() => {
          if (!controller.signal.aborted) setSearchError(term);
        });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [action, floorId, isNew, quotation.customer_id, searchAttempt, selected, term]);

  const submit = async () => {
    if (!canSubmit || !action || submitting.current) return;
    if (needsReview) { setCheckingIdentity(true); return; }
    const body = {
      action,
      ...(isNew ? { new_customer: { name: name.trim(), address: address.trim() || undefined } }
        : {
          customer_id: selected?.id,
          customer_floor_id: selected?.floor_id !== floorId ? selected?.floor_id : undefined,
        }),
      phone_mode: phoneMode,
      phone: phoneMode === "different" ? phone.trim() : undefined,
      expected_updated_at: quotation.updated_at,
    };
    const input = JSON.stringify(body);
    if (request.current?.input !== input) request.current = { input, key: randomUUID() };
    submitting.current = true;
    setSaving(true);
    setError(null);
    try {
      const path = `/quotations/${encodeURIComponent(quotation.id)}/change-customer`;
      const payload = { ...body, request_key: request.current.key };
      const updated = action === "copy" ? await api.post<T>(path, payload, { floorId })
        : await api.patch<T>(path, payload, { floorId });
      onComplete(updated, action);
    } catch (failure) {
      const validation = failure instanceof ApiError && Array.isArray((failure.payload as { detail?: unknown })?.detail);
      setError(validation ? "Check the customer name and mobile number and try again."
        : failure instanceof ApiError ? failure.detail : "The quotation could not be changed. Try again.");
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  };

  if (checkingIdentity) return <CustomerIdentityChoice
    name={name.trim()} phone={reviewPhone} excludeCustomerId={quotation.customer_id}
    autoContinueIfNoMatches onClose={() => setCheckingIdentity(false)}
    onSelect={customer => {
      setSelected({ id: customer.id, name: customer.name, phone: customer.phone, floor_id: customer.floor_id });
      setTargetMode("existing");
      setCheckingIdentity(false);
    }}
    onSeparate={() => { setReviewedIdentity(identity); setCheckingIdentity(false); }}
  />;

  const rows = result?.term === term ? result.rows : null;
  const chooseCustomer = (customer: Customer) => { setSelected(customer); setError(null); };

  return <BottomSheet visible title="Change customer / Copy quotation"
    onClose={() => { if (!submitting.current) onClose(); }} testID="change-quotation-customer-sheet"
    footer={action ? <Button fullWidth label={needsReview ? "Check customer" : actionLabels[action]} onPress={() => void submit()}
      testID="confirm-quotation-customer-change" disabled={!canSubmit} loading={saving} /> : undefined}>
    <View style={styles.form}>
      <View style={styles.group} accessibilityRole="radiogroup" accessibilityLabel="Quotation action">
        {canReplace ? <Choice value="Replace customer" description="Move this quotation to another customer."
          selected={action === "replace"} disabled={saving} testID="choose-replace-quotation-customer"
          onPress={() => { setAction("replace"); setError(null); }} /> : null}
        {canCopy ? <Choice value="Create new copy" description="Create a separate quotation with a new number."
          selected={action === "copy"} disabled={saving} testID="choose-copy-quotation"
          onPress={() => { setAction("copy"); setError(null); }} /> : null}
      </View>

      {action ? <>
        <View style={styles.group}>
          <Text style={type.bodyStrong}>Customer</Text>
          {canCreateCustomer ? <View style={styles.group} accessibilityRole="radiogroup" accessibilityLabel="Customer profile">
            <Choice value="Use an existing customer" selected={!isNew} disabled={saving}
              onPress={() => setTargetMode("existing")} />
            <Choice value="Create a new customer" selected={isNew} disabled={saving}
              testID="quotation-change-new-customer" onPress={() => setTargetMode("new")} />
          </View> : null}
          {isNew ? <>
            <TextField label="Customer name" value={name} onChangeText={setName} maxLength={160}
              editable={!saving} testID="quotation-change-customer-name" />
            <TextField label="Address (optional)" value={address} onChangeText={setAddress} maxLength={500}
              editable={!saving} />
          </> : selected ? <View style={styles.group}>
            <Text style={type.body}>{selected.name}{selected.phone ? ` · ${formatDepartmentPhone(selected.phone, floorId)}` : ""}</Text>
            <Button label="Choose another customer" variant="secondary" disabled={saving} onPress={() => {
              setSelected(null); setResult(null); setSearchError(null); setQuery("");
            }} />
          </View> : <>
            <SearchField accessibilityLabel="Find customer by name or mobile number" placeholder="Customer name or mobile number"
              value={query} onChangeText={value => {
                if (value.trim() !== term) { setResult(null); setSearchError(null); }
                setQuery(value);
              }}
              testID="quotation-change-customer-search" maxLength={200} />
            {term ? searchError === term ? <Button label="Retry customer search" variant="secondary" onPress={() => {
              setSearchError(null); setSearchAttempt(attempt => attempt + 1);
            }} /> : rows ? rows.length ? rows.map(customer => (
              <Button key={customer.id} testID={`quotation-change-customer-${customer.id}`} variant="secondary"
                label={[customer.name, formatDepartmentPhone(customer.phone, floorId)].filter(Boolean).join(" · ")}
                onPress={() => chooseCustomer(customer)} />
            )) : <Text style={type.bodyMuted}>No matching customers.</Text>
              : <Text style={type.bodyMuted} accessibilityLiveRegion="polite">Searching customers…</Text> : null}
          </>}
        </View>

        <View style={styles.group} accessibilityRole="radiogroup" accessibilityLabel="Mobile number">
          <Text style={type.bodyStrong}>Mobile number</Text>
          <Choice value="Keep the existing mobile number" selected={phoneMode === "keep"} disabled={saving}
            description={formatDepartmentPhone(quotation.phone_snapshot, floorId)} testID="quotation-change-keep-mobile"
            onPress={() => setPhoneMode("keep")} />
          <Choice value="Enter a different mobile number" selected={phoneMode === "different"} disabled={saving}
            testID="quotation-change-different-mobile" onPress={() => setPhoneMode("different")} />
          {phoneMode === "different" ? <TextField label="New mobile number" keyboardType="phone-pad"
            value={phone} onChangeText={setPhone} maxLength={48} editable={!saving} testID="quotation-change-mobile" /> : null}
        </View>
      </> : null}
      {error ? <Alert tone="error" title="Action could not be completed" description={error} /> : null}
    </View>
  </BottomSheet>;
}

function Choice({ value, description, selected, disabled, testID, onPress }: {
  value: string; description?: string; selected: boolean; disabled: boolean; testID?: string; onPress: () => void;
}) {
  return <Pressable accessibilityRole="radio" accessibilityState={{ checked: selected, disabled }}
    testID={testID} disabled={disabled} onPress={onPress} style={[styles.choice, selected && styles.selected]}>
    <View style={[styles.radio, selected && styles.checkedRadio]} />
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text style={type.bodyStrong}>{value}</Text>
      {description ? <Text style={type.caption}>{description}</Text> : null}
    </View>
  </Pressable>;
}

const styles = StyleSheet.create({
  form: { gap: spacing.lg },
  group: { gap: spacing.sm },
  choice: {
    flexDirection: "row", alignItems: "center", gap: spacing.md, padding: spacing.md, minHeight: 44,
    borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface,
  },
  selected: { backgroundColor: colors.brandTint, borderColor: colors.brandBorder },
  radio: { width: 16, height: 16, borderRadius: 8, borderWidth: 1, borderColor: colors.controlBorder },
  checkedRadio: { borderWidth: 5, borderColor: colors.brand },
});
