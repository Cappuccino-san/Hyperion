import { BoundedMap } from "./marketCache";

const DISCORD_WEBHOOK_PATH_CAPTURE_RE =
  /^\/api\/(?:v(\d+)\/)?webhooks\/(\d+)\/([A-Za-z0-9_-]+)\/?$/;

function resolveAllowedDiscordApiBase(hostname: string): string | null {
  switch (hostname.toLowerCase()) {
    case "discord.com":
      return "https://discord.com/api/";
    case "discordapp.com":
      return "https://discordapp.com/api/";
    case "ptb.discord.com":
      return "https://ptb.discord.com/api/";
    case "canary.discord.com":
      return "https://canary.discord.com/api/";
    default:
      return null;
  }
}

function hasAllowedDiscordSearchParams(params: URLSearchParams): boolean {
  let valid = true;
  params.forEach((value, key) => {
    if (!valid) return;
    if (key === "wait") {
      if (value !== "true" && value !== "false") valid = false;
      return;
    }
    if (key === "thread_id") {
      if (!/^\d+$/.test(value)) valid = false;
      return;
    }
    valid = false;
  });
  return valid;
}

export function isValidDiscordWebhookUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    if (parsed.port) return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.hash) return false;
    if (!resolveAllowedDiscordApiBase(parsed.hostname)) return false;
    if (!DISCORD_WEBHOOK_PATH_CAPTURE_RE.test(parsed.pathname)) return false;
    return hasAllowedDiscordSearchParams(parsed.searchParams);
  } catch {
    return false;
  }
}

export function buildDiscordWebhookDispatchUrl(
  raw: string,
  options?: { wait?: boolean; preserveWait?: boolean }
): string {
  const parsed = new URL(raw);
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) {
    throw new Error("Invalid Discord webhook URL protocol or authority");
  }
  const safeBase = resolveAllowedDiscordApiBase(parsed.hostname);
  if (!safeBase) {
    throw new Error("Disallowed Discord webhook host");
  }
  const pathMatch = DISCORD_WEBHOOK_PATH_CAPTURE_RE.exec(parsed.pathname);
  if (!pathMatch) {
    throw new Error("Invalid Discord webhook path");
  }
  const [, rawVersion, rawWebhookId, rawWebhookToken] = pathMatch;
  const versionPart = rawVersion ? `v${Number.parseInt(rawVersion, 10)}/` : "";
  const safeWebhookId = encodeURIComponent(rawWebhookId);
  const safeWebhookToken = encodeURIComponent(rawWebhookToken);

  const query = new URLSearchParams();
  const threadId = parsed.searchParams.get("thread_id");
  if (threadId && /^\d+$/.test(threadId)) {
    query.set("thread_id", threadId);
  }
  if (options?.wait) {
    query.set("wait", "true");
  } else if (options?.preserveWait) {
    const waitParam = parsed.searchParams.get("wait");
    if (waitParam === "true" || waitParam === "false") {
      query.set("wait", waitParam);
    }
  }
  const qs = query.toString();
  const pathSuffix = `${versionPart}webhooks/${safeWebhookId}/${safeWebhookToken}${qs ? `?${qs}` : ""}`;
  switch (parsed.hostname.toLowerCase()) {
    case "discord.com":
      return `https://discord.com/api/${pathSuffix}`;
    case "discordapp.com":
      return `https://discordapp.com/api/${pathSuffix}`;
    case "ptb.discord.com":
      return `https://ptb.discord.com/api/${pathSuffix}`;
    case "canary.discord.com":
      return `https://canary.discord.com/api/${pathSuffix}`;
    default:
      throw new Error("Disallowed Discord webhook host");
  }
}

export function sanitizeDiscordWebhookUrl(raw: unknown): { url?: string; invalid: boolean } {
  if (raw == null) return { url: undefined, invalid: false };
  if (typeof raw !== "string") return { url: undefined, invalid: true };
  const trimmed = raw.trim();
  if (!trimmed) return { url: undefined, invalid: false };
  if (!isValidDiscordWebhookUrl(trimmed)) return { url: undefined, invalid: true };
  return {
    url: buildDiscordWebhookDispatchUrl(trimmed, { preserveWait: true }),
    invalid: false,
  };
}

export const MAX_DISCORD_DEDUP_ENTRIES = 1024;
export const DISCORD_DEDUP_TTL_MS = 3_600_000;

export class DiscordAlertDedupCache {
  private readonly entries: BoundedMap<string, number>;
  private readonly ttlMs: number;

  constructor(
    maxEntries: number = MAX_DISCORD_DEDUP_ENTRIES,
    ttlMs: number = DISCORD_DEDUP_TTL_MS
  ) {
    this.entries = new BoundedMap<string, number>(maxEntries);
    this.ttlMs = Math.max(1, ttlMs);
  }

  get size(): number {
    return this.entries.size;
  }

  pruneExpired(nowMs: number = Date.now()): number {
    let removed = 0;
    this.entries.forEach((ts, key) => {
      if (nowMs - ts >= this.ttlMs) {
        this.entries.delete(key);
        removed++;
      }
    });
    return removed;
  }

  isDuplicate(eventId: string, nowMs: number = Date.now()): boolean {
    const existingTs = this.entries.get(eventId);
    if (existingTs === undefined) return false;
    if (nowMs - existingTs >= this.ttlMs) {
      this.entries.delete(eventId);
      return false;
    }
    return true;
  }

  record(eventId: string, nowMs: number = Date.now()): void {
    this.pruneExpired(nowMs);
    this.entries.set(eventId, nowMs);
  }
}
