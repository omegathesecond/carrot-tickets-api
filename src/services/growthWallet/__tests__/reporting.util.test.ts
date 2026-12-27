import { localMonth, localDayBoundary, reportingTimeZone } from "../reporting.util";
it("groups a UTC month-end instant into the account's local month", () => {
  expect(localMonth(new Date("2026-11-30T23:30:00Z"), "Africa/Mbabane")).toBe("2026-12");
  expect(localMonth(new Date("2026-12-01T01:00:00Z"), "America/New_York")).toBe("2026-11");
});
it("uses half-open local-day bounds on a DST transition", () => {
  const start = localDayBoundary("2026-03-08", "America/New_York");
  const end = localDayBoundary("2026-03-08", "America/New_York", true);
  expect(start.toISOString()).toBe("2026-03-08T05:00:00.000Z");
  expect(end.toISOString()).toBe("2026-03-09T04:00:00.000Z");
  expect(end.getTime() - start.getTime()).toBe(23 * 3600000);
});
it("handles local month and year rollover and rejects unknown zones", () => {
  expect(localDayBoundary("2026-12-31", "Africa/Mbabane", true).toISOString()).toBe("2026-12-31T22:00:00.000Z");
  expect(() => reportingTimeZone("Broken/Zone")).toThrow();
});
