/** Formatting helpers shared by the UI, pipeline and tests. */

/** Seconds -> "mm:ss" (or "h:mm:ss" past an hour). Negative and NaN become "00:00". */
export function formatClock(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Parse "mm:ss", "h:mm:ss", "1:02" or a numeric second value into "(m)m:ss" / "h:mm:ss". */
export function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return formatClock(value);
  }
  if (typeof value !== "string") return null;
  const raw = value.trim().replace(/^\[|\]$/g, "");
  const match = raw.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const [, h, m, s] = match;
  if (Number(s) >= 60) return null;
  if (h === undefined && Number(m) >= 60) return null;
  if (h !== undefined) return `${Number(h)}:${String(Number(m)).padStart(2, "0")}:${s}`;
  return `${String(Number(m)).padStart(2, "0")}:${s}`;
}

/** US dollars with cents, e.g. $0.07. Keeps four decimals for sub-cent values. */
export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount)) return "$0.00";
  if (amount > 0 && amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

/** Round up to whole cents, so a max estimate never looks cheaper than it can be. */
export function roundUpCents(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  return Math.ceil(amount * 100 - 1e-9) / 100;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

/** Collapse all whitespace to single spaces and trim. */
export function cleanInline(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Only http(s) URLs are allowed as outbound source links. */
export function safeHttpUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}
