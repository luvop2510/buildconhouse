import { createContext, useContext } from "react";
import Feather from "@expo/vector-icons/Feather";
import { Pressable } from "react-native";

import { Text } from "@/src/components/AppText";
import { color, layout, radius } from "@/src/design/tokens";

export const WorkspaceControlsCollapsed = createContext(false);

export function useWorkspaceControlsCollapsed() {
  return useContext(WorkspaceControlsCollapsed);
}

export function WorkspaceControlsToggle({ collapsed, onPress, compact }: {
  collapsed: boolean;
  onPress: () => void;
  compact?: boolean;
}) {
  const label = collapsed ? "Show controls" : "Hide controls";
  return (
    <Pressable
      testID="workspace-controls-toggle"
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: !collapsed }}
      aria-expanded={!collapsed}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 44, minWidth: 44, paddingHorizontal: compact ? 0 : 12,
        flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
        backgroundColor: pressed ? color.sunken : color.surface,
        borderWidth: layout.hairline, borderColor: color.line, borderRadius: radius.md,
      })}
    >
      <Feather name={collapsed ? "minimize-2" : "maximize-2"} size={17} color={color.action} />
      {compact ? null : <Text style={{ fontSize: 13, color: color.ink }}>{label}</Text>}
    </Pressable>
  );
}
