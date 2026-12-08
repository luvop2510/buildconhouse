/** Correct the legacy Kitchen account label on profile surfaces. */
export function employeeDisplayName(name?: string | null) {
  return name?.trim().toLowerCase() === "kitchan" ? "Kitchen" : name ?? undefined;
}
