export interface DateRangeConfig {
  // Query parameter names. Omit both when the dates only appear as {from}/{to} placeholders.
  param_from?: string;
  param_to?: string;
  format: "iso" | "iso_date" | "unix" | "unix_ms";
  lookback_days: number;
  // For APIs that cap the range of one request: ask for at most this many days at a time.
  window_days?: number;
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
  return {
    ...(window !== undefined ? { window_days: window as number } : {}),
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

export function dateRangeValues(
  cfg: DateRangeConfig,
  now: Date = new Date(),
): { from: string; to: string } {
  const start = new Date(now.getTime() - cfg.lookback_days * 86_400_000);
  return { from: formatDate(start, cfg.format), to: formatDate(now, cfg.format) };
}

// The whole range, or consecutive windows of window_days covering it, oldest first.
export function dateWindows(
  cfg: DateRangeConfig,
  now: Date = new Date(),
): { from: string; to: string }[] {
  if (!cfg.window_days) return [dateRangeValues(cfg, now)];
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
