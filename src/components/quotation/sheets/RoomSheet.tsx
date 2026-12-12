// Room add/rename bottom sheet.
import { Pressable, StyleSheet, View } from "react-native";
import { Text, TextInput } from "@/src/components/AppText";

import { BottomSheet } from "@/src/components/BottomSheet";
import { Button } from "@/src/components/ui";
import { colors, radius, spacing } from "@/src/theme/tokens";
import { SANITARY_FLOOR_ID } from "@/src/constants/floors";

import { useBuilder } from "../context/BuilderContext";
import { DEFAULT_ROOMS } from "../helpers/types";

const SANITARY_ROOM_PRESETS = [
  "MASTER BATHROOM",
  "SON BATHROOM",
  "DAUGHTER BATHROOM",
  "GUEST BATHROOM",
  "THEATER BATHROOM",
  "KID’S BATHROOM",
  "PARENTS BATHROOM",
  "PARKING BATHROOM",
  "POWDER BATHROOM",
  "CHILDREN BATHROOM",
  "COMMON TOILET",
  "KITCHEN",
  "LIVING",
];

export function RoomSheet() {
  const b = useBuilder();
  const cur = b.roomSheet;
  const sanitaryAdd = cur?.kind === "add" && b.activeFloorId === SANITARY_FLOOR_ID;
  const suggestions = sanitaryAdd ? SANITARY_ROOM_PRESETS : DEFAULT_ROOMS.filter(room => !b.s.rooms.includes(room));
  const close = () => b.setRoomSheet(null);

  const submit = () => {
    if (cur?.kind === "add") b.addRoom(b.roomInput);
    else if (cur?.kind === "rename") b.renameRoom(cur.name, b.roomInput);
    close();
  };

  return (
    <BottomSheet
      visible={!!cur}
      onClose={close}
      title={cur?.kind === "add" ? "Add room" : "Rename room"}
      testID="room-sheet"
      footer={
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          <Button label="Cancel" variant="secondary" onPress={close} />
          <Button label={cur?.kind === "add" ? "Add" : "Done"} testID="submit-room" onPress={submit} />
        </View>
      }
    >
      <View style={{ gap: spacing.md }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {suggestions.map((r) => (
            <Pressable
              key={r}
              testID={`suggest-${r}`}
              accessibilityRole="button"
              accessibilityState={{ selected: b.roomInput === r }}
              onPress={() => b.setRoomInput(r)}
              style={[styles.suggestion, b.roomInput === r && styles.selectedSuggestion]}
            >
              <Text style={styles.suggestionLabel}>{r}</Text>
            </Pressable>
          ))}
        </View>
        <TextInput
          testID="room-input"
          value={b.roomInput}
          onChangeText={b.setRoomInput}
          accessibilityLabel="Room name"
          placeholder={sanitaryAdd ? "e.g. MASTER BATHROOM" : "e.g. Master Bath"}
          style={styles.bigInput}
          autoFocus={!sanitaryAdd}
        />
      </View>
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  bigInput: {
    borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface,
    borderRadius: radius.md, paddingHorizontal: 14, paddingVertical: 12, fontSize: 15, color: colors.onSurface,
  },
  suggestion: {
    minHeight: 44, maxWidth: "100%", justifyContent: "center",
    paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999,
    backgroundColor: colors.surfaceTertiary, borderWidth: 1, borderColor: colors.border,
  },
  selectedSuggestion: { borderColor: colors.onSurfaceSecondary },
  suggestionLabel: { fontSize: 13, fontWeight: "600", color: colors.onSurfaceSecondary },
});
