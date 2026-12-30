export interface DateRangeConfig {
  // Query parameter names. Omit both when the dates only appear as {from}/{to} placeholders.
  param_from?: string;
  param_to?: string;
  format: "iso" | "iso_date" | "unix" | "unix_ms";
  lookback_days: number;
  // For APIs that cap the range of one request: ask for at most this many days at a time.
  window_days?: number;
  // IANA zone whose calendar dates to use, e.g. Pacific/Auckland. UTC when unset. iso_date only:
  // the other formats are exact instants.
  time_zone?: string;
}

export type PaginationConfig =
  | { type: "cursor"; cursor_param: string; cursor_path: string; data_path?: string }
  // One request (per date window), keeping the rows at data_path.
  | { type: "single"; data_path?: string }
  | { type: "page"; page_param: string; limit_param: string; limit: number; data_path?: string }
  | {
      type: "offset";
      offset_param: string;
      limit_param: string;
      limit: number;
      data_path?: string;
    };

function isTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function validateDateRangeConfig(raw: unknown): DateRangeConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as Record<string, unknown>;
  const hasParams = c.param_from !== undefined || c.param_to !== undefined;
  if (hasParams && (typeof c.param_from !== "string" || !c.param_from)) return null;
  if (hasParams && (typeof c.param_to !== "string" || !c.param_to)) return null;
  if (!["iso", "iso_date", "unix", "unix_ms"].includes(c.format as string)) return null;
  if (
    typeof c.lookback_days !== "number" ||
    c.lookback_days < 0 ||
    !Number.isFinite(c.lookback_days)
  )
    return null;
  const window = c.window_days;
  if (window !== undefined && !(Number.isInteger(window) && (window as number) > 0)) return null;
  const zone = c.time_zone;
  if (zone !== undefined && !(c.format === "iso_date" && isTimeZone(zone))) return null;
  return {
    ...(window !== undefined ? { window_days: window as number } : {}),
    ...(zone !== undefined ? { time_zone: zone } : {}),
    ...(hasParams ? { param_from: c.param_from as string, param_to: c.param_to as string } : {}),
    format: c.format as DateRangeConfig["format"],
    lookback_days: c.lookback_days,
  };
}

export function validatePaginationConfig(raw: unknown): PaginationConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (c.data_path !== undefined && typeof c.data_path !== "string") return null;
  const data_path = typeof c.data_path === "string" ? c.data_path : undefined;
  if (c.type === "single") return { type: "single", data_path };
  if (c.type === "offset" || c.type === "page") {
    const positionKey = c.type === "offset" ? "offset_param" : "page_param";
    const position = c[positionKey];
    if (typeof position !== "string" || !position) return null;
    if (typeof c.limit_param !== "string" || !c.limit_param) return null;
    if (typeof c.limit !== "number" || !Number.isInteger(c.limit) || c.limit < 1) return null;
    const rest = { limit_param: c.limit_param, limit: c.limit, data_path };
    return c.type === "offset"
      ? { type: "offset", offset_param: position, ...rest }
      : { type: "page", page_param: position, ...rest };
  }
  if (c.type !== "cursor") return null;
  if (typeof c.cursor_param !== "string" || !c.cursor_param) return null;
  if (typeof c.cursor_path !== "string" || !c.cursor_path) return null;
  return { type: "cursor", cursor_param: c.cursor_param, cursor_path: c.cursor_path, data_path };
}

function formatDate(date: Date, fmt: DateRangeConfig["format"]): string {
  switch (fmt) {
    case "iso":
      return date.toISOString();
    case "iso_date":
      return date.toISOString().split("T")[0]!;
    case "unix":
      return String(Math.floor(date.getTime() / 1000));
    case "unix_ms":
      return String(date.getTime());
    default:
      throw new Error(`Unknown date format: ${fmt as string}`);
  }
}

// Today's date in the configured zone, as UTC midnight. Counting days from there can't skip or
// repeat one when the zone's clocks change.
function rangeEnd(cfg: DateRangeConfig, now: Date): Date {
  if (!cfg.time_zone) return now;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: cfg.time_zone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(now);
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return new Date(Date.UTC(part("year"), part("month") - 1, part("day")));
}

export function dateRangeValues(
  cfg: DateRangeConfig,
  at: Date = new Date(),
): { from: string; to: string } {
  const now = rangeEnd(cfg, at);
  const start = new Date(now.getTime() - cfg.lookback_days * 86_400_000);
  return { from: formatDate(start, cfg.format), to: formatDate(now, cfg.format) };
}

// The whole range, or consecutive windows of window_days covering it, oldest first.
export function dateWindows(
  cfg: DateRangeConfig,
  at: Date = new Date(),
): { from: string; to: string }[] {
  if (!cfg.window_days) return [dateRangeValues(cfg, at)];
  const now = rangeEnd(cfg, at);
  const day = 86_400_000;
  const windows: { from: string; to: string }[] = [];
  let start = now.getTime() - cfg.lookback_days * day;
  while (start <= now.getTime()) {
    // Both ends are inclusive, so the next window starts the day after this one ends.
    const end = Math.min(start + (cfg.window_days - 1) * day, now.getTime());
    windows.push({
      from: formatDate(new Date(start), cfg.format),
      to: formatDate(new Date(end), cfg.format),
    });
    start = end + day;
  }
  return windows;
}

export function fillDatePlaceholders(text: string, range: { from: string; to: string }): string {
  return text.replaceAll("{from}", range.from).replaceAll("{to}", range.to);
}

export interface McpSourceConfig {
  tool: string;
  arguments?: Record<string, unknown>;
  data_path?: string;
  pagination?: { cursor_argument: string; cursor_path: string };
}

export function validateMcpSourceConfig(raw: unknown): McpSourceConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.tool !== "string" || !c.tool) return null;
  if (
    c.arguments !== undefined &&
    (typeof c.arguments !== "object" || c.arguments === null || Array.isArray(c.arguments))
  )
    return null;
  if (c.data_path !== undefined && typeof c.data_path !== "string") return null;
  if (c.pagination !== undefined) {
    const p = c.pagination as Record<string, unknown> | null;
    if (typeof p?.cursor_argument !== "string" || !p.cursor_argument) return null;
    if (typeof p.cursor_path !== "string" || !p.cursor_path) return null;
  }
  return raw as McpSourceConfig;
}
