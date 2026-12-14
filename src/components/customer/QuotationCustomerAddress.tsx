import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { BottomSheet } from "@/src/components/BottomSheet";
import { Text } from "@/src/components/AppText";
import { Button } from "@/src/components/ui";
import { api } from "@/src/api/client";
import type { Customer } from "@/src/components/quotation/helpers/types";
import { spacing, type } from "@/src/theme/tokens";

type SavedAddress = { address: string; source: "customer" | "project" | "quotation"; city?: string; site?: string; reference?: string };
type Details = { customer: Customer; default_address: string | null; addresses: SavedAddress[] };

export function QuotationCustomerAddress({ customer, floorId, suggestedAddress, onApply, onClose }: {
  customer: Customer;
  floorId: string;
  suggestedAddress?: string | null;
  onApply: (customer: Customer) => void;
  onClose: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [details, setDetails] = useState<Details | null>(null);
  const [error, setError] = useState(false);
  const apply = useRef(onApply);
  apply.current = onApply;
  useEffect(() => {
    const controller = new AbortController();
    setDetails(null);
    setError(false);
    void api.get<Details>(`/customers/${encodeURIComponent(customer.id)}/quotation-profile`, {
      floorId, signal: controller.signal, cacheMs: 0,
    }).then(result => {
      if (controller.signal.aborted) return;
      if (!result?.customer || !Array.isArray(result.addresses)) {
        setError(true);
        return;
      }
      if (suggestedAddress?.trim() && !result.addresses.some(option => option.address.trim().toLowerCase() === suggestedAddress.trim().toLowerCase())) {
        setDetails({ ...result, addresses: [...result.addresses, { address: suggestedAddress.trim(), source: "project", reference: "Selected record" }] });
        return;
      }
      const profile = result.customer;
      if (result.default_address || !result.addresses.length) {
        apply.current({ ...profile, address: result.default_address || "" });
      } else {
        setDetails(result);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [customer.id, floorId, suggestedAddress, attempt]);

  return <BottomSheet visible title="Quotation address" onClose={onClose}>
    <View style={{ gap: spacing.md }}>
      <Text style={type.bodyStrong}>{customer.name}</Text>
      {details ? <>
        <Text style={type.body}>Choose the address for this quotation.</Text>
        {details.addresses.map(option => <View key={option.address} style={{ gap: spacing.xs }}>
          <Text style={type.caption}>{[option.source === "customer" ? "Customer profile" :
            option.source === "project" ? "Project" : "Previous quotation", option.reference, option.site, option.city].filter(Boolean).join(" · ")}</Text>
          <Button label={option.address} variant="secondary" onPress={() => onApply({
            ...details.customer, address: option.address, property_name: option.site || details.customer.property_name,
          })} />
        </View>)}
        <Button label="Enter another address" variant="ghost" onPress={() => onApply({ ...details.customer, address: "" })} />
      </> : error ? <>
        <Text accessibilityRole="alert" style={type.body}>Saved addresses could not be checked.</Text>
        <Button label="Retry" onPress={() => setAttempt(value => value + 1)} />
        <Button label={customer.address ? "Use profile address" : "Enter address manually"} variant="secondary" onPress={() => onApply(customer)} />
      </> : <Text accessibilityLiveRegion="polite" style={type.body}>Checking saved addresses…</Text>}
    </View>
  </BottomSheet>;
}
