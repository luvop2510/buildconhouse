import { ReferrerField } from "@/src/components/customer/ReferrerField";
import { KITCHEN_FLOOR_ID } from "@/src/constants/floors";
import { useState } from "react";
import { useBp } from "@/src/design/responsive";
import { View } from "react-native";
import { KitchenButton as Button, KitchenFieldRow, KitchenTextField as TextField } from "./KitchenPrimitives";
import type { KitchenLead } from "@/src/api/kitchenProjects";
import { KitchenDateField } from "./KitchenFilters";
import { Choice } from "./shared";
import { spacing } from "@/src/theme/tokens";
const leadStatuses = ["New", "Contacted", "Qualified", "Lost"] as const;
export function LeadFields({ value, onChange, disabled, prefix = "kitchen-lead", visitIntake = false, showPrivateDetails = true, allowCreateReferrer = true }: { value: KitchenLead; onChange: (lead: KitchenLead) => void; disabled?: boolean; prefix?: string; visitIntake?: boolean; showPrivateDetails?: boolean; allowCreateReferrer?: boolean }) {
  const { isPhone, isTablet } = useBp();
  const [showDetails, setShowDetails] = useState(Boolean(value.kitchen_type || value.notes));
  return <View style={{ gap: isPhone ? 12 : isTablet ? 16 : 24 }}>
    <KitchenFieldRow stack={!isTablet} gap={isPhone ? 12 : isTablet ? 16 : 24}>
    {!visitIntake ? <View style={isTablet && { flex: 1, minWidth: 0 }}>
    <KitchenDateField label="Lead date" value={value.lead_date || ""} onChange={lead_date => onChange({ ...value, lead_date: lead_date || null })} disabled={disabled} testID={`${prefix}-date`} />
    </View> : null}
    <View style={isTablet && { flex: 1, minWidth: 0 }}>
    <ReferrerField label="Architect / Interior designer" floorId={KITCHEN_FLOOR_ID} disabled={disabled} allowCreate={!disabled && allowCreateReferrer} value={value.referrer_id && value.referrer_type ? { id: value.referrer_id, name: value.referrer_name || "", type: value.referrer_type, company: value.referrer_company } : null} onChange={referrer => onChange({ ...value, referrer_id: referrer?.id || null, referrer_name: referrer?.name || null, referrer_type: referrer?.type || null, referrer_company: referrer?.company || null })} />
    </View>
    </KitchenFieldRow>
    <Choice label="Lead status" value={value.status} values={leadStatuses} onChange={status => onChange({ ...value, status })} disabled={disabled} testID={`${prefix}-status`} />
    {value.status === "Lost" ? <TextField label="Lost reason (required)" value={value.lost_reason || ""} onChangeText={lost_reason => onChange({ ...value, lost_reason })} editable={!disabled} multiline testID={`${prefix}-lost-reason`} /> : null}
    {!visitIntake ? <Button label={showDetails ? "Hide enquiry details" : "Add enquiry details"} variant="secondary" onPress={() => setShowDetails(value => !value)} testID={`${prefix}-details-toggle`} /> : null}
    <View style={{ gap: spacing.md, display: showDetails || visitIntake ? "flex" : "none" }}>
    {visitIntake ? <>
      <KitchenFieldRow stack={!isTablet} gap={spacing.md}>
      <TextField containerStyle={isTablet ? { flex: 1 } : undefined} label="Project / site details" value={value.site_location || ""} onChangeText={site_location => onChange({ ...value, site_location })} editable={!disabled} testID={`${prefix}-site`} />
      <TextField containerStyle={isTablet ? { flex: 1 } : undefined} label="Enquiry source" value={value.lead_source || ""} onChangeText={lead_source => onChange({ ...value, lead_source })} editable={!disabled} testID={`${prefix}-source`} />
      </KitchenFieldRow>
      {showPrivateDetails ? <TextField label="Budget (₹)" value={value.budget || ""} onChangeText={budget => onChange({ ...value, budget: budget || null })} editable={!disabled} keyboardType="decimal-pad" testID={`${prefix}-budget`} /> : null}
    </> : null}
    <Choice label="Kitchen type" value={value.kitchen_type || ""} values={["", "New kitchen", "Renovation", "Other"]} onChange={kitchen_type => onChange({ ...value, kitchen_type: kitchen_type || null })} disabled={disabled} testID={`${prefix}-type`} />
    {showPrivateDetails ? <TextField label={visitIntake ? "Enquiry details and notes" : "Lead notes"} value={value.notes || ""} onChangeText={notes => onChange({ ...value, notes })} editable={!disabled} multiline testID={`${prefix}-notes`} /> : null}
    </View>
  </View>;
}
