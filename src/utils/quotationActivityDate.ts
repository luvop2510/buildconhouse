const activityDate = new Intl.DateTimeFormat("en-IN", {
  day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata",
});

export function quotationActivityDate(quotation: { updated_at?: string | null; created_at?: string | null }): string {
  for (const value of [quotation.updated_at, quotation.created_at]) {
    if (!value) continue;
    const date = new Date(value);
    if (Number.isFinite(date.getTime())) return activityDate.format(date);
  }
  return "—";
}
