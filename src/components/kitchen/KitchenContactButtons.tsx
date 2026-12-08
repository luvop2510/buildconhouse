import { createElement } from "react";
import { Linking, Platform, Pressable, View } from "react-native";
import { Text } from "@/src/components/AppText";
import { kitchenType as type } from "./KitchenPrimitives";

const phoneHelp = "No valid mobile number is saved for this customer.";

function indianMobile(phone: string | null) {
  if (!phone || !/^\+?[\d\s().-]+$/.test(phone.trim())) return null;
  let digits = phone.replace(/\D/g, "");
  if (digits.length === 14 && digits.startsWith("0091")) digits = digits.slice(4);
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : null;
}

export function KitchenContactButtons({ phone, onError }: { phone: string | null; onError: (message: string) => void }) {
  const mobile = indianMobile(phone);
  const actions = [
    { title: "Call", href: mobile && `tel:+91${mobile}`, color: "#1D4ED8", fill: "#EFF6FF" },
    { title: "WhatsApp", href: mobile && `https://wa.me/91${mobile}`, color: "#166534", fill: "#F0FDF4" },
  ];
  return <View style={{ gap: 2 }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {actions.map(action => {
        const appearance = { minHeight: 44, minWidth: 72, paddingHorizontal: 11, alignItems: "center" as const,
          justifyContent: "center" as const, borderWidth: 1, borderColor: action.color, borderRadius: 7, backgroundColor: action.fill };
        if (Platform.OS === "web") {
          const style = { display: "inline-flex", minHeight: 44, minWidth: 72, alignItems: "center", justifyContent: "center",
            padding: "0 11px", border: `1px solid ${action.color}`, borderRadius: 7, background: action.fill, color: action.color,
            textDecoration: "none", fontSize: 14, fontWeight: 600, opacity: action.href ? 1 : 0.6, boxSizing: "border-box" };
          return action.href
            ? createElement("a", { key: action.title, href: action.href, style,
              ...(action.title === "WhatsApp" ? { target: "_blank", rel: "noopener noreferrer" } : {}) }, action.title)
            : createElement("button", { key: action.title, type: "button", disabled: true, title: phoneHelp,
              "aria-label": `${action.title}. ${phoneHelp}`, style }, action.title);
        }
        return <Pressable key={action.title} disabled={!action.href} accessibilityState={{ disabled: !action.href }}
          accessibilityRole="link" accessibilityLabel={action.title} accessibilityHint={!action.href ? phoneHelp : undefined}
          onPress={() => { if (action.href) void Linking.openURL(action.href).catch(() => onError(`Could not open ${action.title} on this device.`)); }}
          style={[appearance, { opacity: action.href ? 1 : 0.6 }]}>
          <Text style={[type.bodyStrong, { fontSize: 14, color: action.color }]}>{action.title}</Text>
        </Pressable>;
      })}
    </View>
    {!mobile ? <Text style={type.caption}>Mobile number unavailable</Text> : null}
  </View>;
}
