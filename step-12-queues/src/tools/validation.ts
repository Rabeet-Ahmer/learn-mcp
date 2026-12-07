const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Validates a strict calendar `YYYY-MM-DD` date string (rejects e.g. `2026-02-31`). */
export function isValidIsoCalendarDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** Escapes SQL LIKE wildcards (`%`, `_`, `\`) before wrapping in `%...%`. */
export function toContainsLikePattern(term: string): string {
  const escaped = term.replace(/[\\%_]/g, "\\$&");
  return `%${escaped}%`;
}
