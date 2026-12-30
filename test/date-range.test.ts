import { describe, expect, it } from "vitest";
import {
  type DateRangeConfig,
  dateRangeValues,
  dateWindows,
  validateDateRangeConfig,
} from "../src/loaders/config-types.ts";
import { retryDelaySeconds } from "../src/loaders/rate-limit.ts";

const utc: DateRangeConfig = { format: "iso_date", lookback_days: 7 };
const nz: DateRangeConfig = { ...utc, time_zone: "Pacific/Auckland" };

describe("date_range_config time_zone", () => {
  it("uses UTC dates when unset", () => {
    expect(dateRangeValues(utc, new Date("2026-12-30T19:32:00Z"))).toEqual({
      from: "2026-12-23",
      to: "2026-12-30",
    });
  });

  it.each([
    ["NZDT morning", "2026-12-30T19:00:00Z", "2026-12-24", "2026-12-31"],
    ["NZDT just before midnight", "2026-12-30T10:59:59Z", "2026-12-23", "2026-12-30"],
    ["NZDT midnight", "2026-12-30T11:00:00Z", "2026-12-24", "2026-12-31"],
    ["NZST morning", "2026-07-14T19:00:00Z", "2026-07-08", "2026-07-15"],
    ["NZST just before midnight", "2026-07-14T11:59:59Z", "2026-07-07", "2026-07-14"],
    ["NZST midnight", "2026-07-14T12:00:00Z", "2026-07-08", "2026-07-15"],
    ["afternoon, when both dates agree", "2026-07-15T02:00:00Z", "2026-07-08", "2026-07-15"],
  ])("ends on the local date: %s", (_, now, from, to) => {
    expect(dateRangeValues(nz, new Date(now))).toEqual({ from, to });
    expect(dateWindows({ ...nz, window_days: 364 }, new Date(now))).toEqual([{ from, to }]);
  });

  // Clocks go forward on 27 September 2026 and back on 5 April 2026.
  it.each([
    ["2026-09-30T19:00:00Z", "2026-10-01"],
    ["2026-04-07T19:00:00Z", "2026-04-08"],
  ])("neither skips nor repeats a day across a clock change (%s)", (now, last) => {
    const days = dateWindows({ ...nz, window_days: 1 }, new Date(now));
    const end = Date.parse(last);
    expect(days.map((d) => d.from)).toEqual(
      Array.from({ length: 8 }, (_, i) =>
        new Date(end - (7 - i) * 86_400_000).toISOString().slice(0, 10),
      ),
    );
    expect(days.every((d) => d.from === d.to)).toBe(true);
  });

  it("keeps a valid zone and rejects unknown ones or exact-time formats", () => {
    expect(validateDateRangeConfig(nz)).toEqual(nz);
    expect(validateDateRangeConfig(utc)).toEqual(utc);
    expect(validateDateRangeConfig({ ...utc, time_zone: "Pacific/Nowhere" })).toBeNull();
    expect(validateDateRangeConfig({ ...utc, time_zone: 13 })).toBeNull();
    expect(validateDateRangeConfig({ ...nz, format: "unix" })).toBeNull();
  });
});

describe("retryDelaySeconds", () => {
  it("spaces out retries of a source that is down, and leaves other failures alone", () => {
    const down = "Error: Token request failed: 504 Gateway Timeout";
    expect([1, 2, 3].map((n) => retryDelaySeconds(down, n))).toEqual([120, 240, 480]);
    expect(retryDelaySeconds("Error: MCP tools/call failed: HTTP 502 Bad Gateway", 1)).toBe(120);
    expect(retryDelaySeconds("Error: Upstream HTTP error: 429 Too Many Requests", 2)).toBe(600);
    expect(retryDelaySeconds("Error: Upstream HTTP error: 404 Not Found", 1)).toBeUndefined();
  });
});
