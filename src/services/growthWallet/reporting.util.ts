import { HttpError } from "@utils/httpError.util";
import { EVENT_TIMEZONE } from "@utils/eventTime.util";

export const EARNINGS_SOURCES = ["users", "tickets", "accommodation", "transport", "experiences", "services", "bonuses", "reversals", "redeemed"] as const;
export const SOURCE_CATEGORIES: Record<string, string[]> = {
  users: ["acquisition", "activation", "reactivation"], tickets: ["ticket"],
  accommodation: ["accommodation"], transport: ["transport"], experiences: ["experience"],
  services: ["supplier", "restaurant"], bonuses: ["repeat-event", "level-benefit"],
};
export const STATUS_KINDS: Record<string, string> = {
  pending: "award", cleared: "clear", reserved: "reserve", redeemed: "fulfil", reversed: "reversal", released: "release",
};
export function reportingTimeZone(value: string = EVENT_TIMEZONE): string {
  try { return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone; }
  catch { throw new HttpError(400, "Choose a valid reporting timezone"); }
}
export function localMonth(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit" }).formatToParts(date);
  return `${parts.find(p => p.type === "year")!.value}-${parts.find(p => p.type === "month")!.value}`;
}
/** Convert a local calendar boundary to an instant, including DST changes. */
export function localDayBoundary(day: string, timeZone: string, nextDay = false): Date {
  const target = new Date(day + "T00:00:00.000Z");
  if (nextDay) target.setUTCDate(target.getUTCDate() + 1);
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  let instant = target.getTime();
  for (let i = 0; i < 5; i++) {
    const fields = Object.fromEntries(formatter.formatToParts(new Date(instant)).map(p => [p.type, p.value]));
    const shown = Date.UTC(Number(fields.year), Number(fields.month) - 1, Number(fields.day), Number(fields.hour), Number(fields.minute), Number(fields.second));
    const correction = target.getTime() - shown;
    if (!correction) return new Date(instant);
    instant += correction;
  }
  throw new HttpError(400, "This local date has no midnight in the selected timezone; choose another date");
}
