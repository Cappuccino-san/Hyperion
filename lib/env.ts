import { z } from "zod";
import { isValidDiscordWebhookUrl } from "./discordWebhook";

/**
 * Centralized Fail-Fast Environment Configuration & Safety Schema
 *
 * Validates all 28 Hyperion runtime environment variables at startup using Zod:
 * - Enforces fail-closed execution mode defaults (`PAPER_SHADOW`).
 * - Blocks `HYPERION_EXECUTION_MODE=LIVE` unless armed with a >=16-char
 *   `HYPERION_LIVE_ARM_TOKEN` AND at least one configured brokerage adapter.
 * - Rejects malformed persistence URLs, partial paired credentials (Upstash,
 *   Alpaca, Tradier), and non-allowlisted Discord webhook URLs before runtime.
 * - Never logs or echoes raw secret values in validation errors.
 */

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
};

const optionalNonEmptyString = () =>
  z.preprocess(emptyToUndefined, z.string().min(1).optional());

function urlWithProtocols(protocols: ReadonlyArray<string>, label: string) {
  return z.preprocess(
    emptyToUndefined,
    z
      .string()
      .refine(
        (raw) => {
          try {
            const parsed = new URL(raw);
            return protocols.includes(parsed.protocol.toLowerCase());
          } catch {
            return false;
          }
        },
        {
          message: `Must be a valid ${label} URL (${protocols.join(" or ")})`,
        }
      )
      .optional()
  );
}

const executionModeSchema = z.preprocess(
  (value) => {
    const normalized = emptyToUndefined(value);
    return typeof normalized === "string" ? normalized.toUpperCase() : normalized;
  },
  z.enum(["PAPER_SHADOW", "LIVE"]).default("PAPER_SHADOW")
);

const executionRoleSchema = z.preprocess(
  (value) => {
    const normalized = emptyToUndefined(value);
    return typeof normalized === "string" ? normalized.toLowerCase() : normalized;
  },
  z.enum(["leader", "observer", "auto"]).default("auto")
);

const daemonIntervalMsSchema = z.preprocess(
  (value) => {
    const normalized = emptyToUndefined(value);
    if (normalized === undefined) return undefined;
    if (typeof normalized === "number") return normalized;
    if (typeof normalized === "string" && /^\d+$/.test(normalized)) {
      return Number.parseInt(normalized, 10);
    }
    return normalized;
  },
  z
    .number({ invalid_type_error: "Must be a positive integer in milliseconds (>= 1000)" })
    .int("Must be an integer in milliseconds")
    .min(1000, "Must be at least 1000 ms")
    .optional()
);

const discordWebhookUrlSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .refine((raw) => isValidDiscordWebhookUrl(raw), {
      message: "Must be an official HTTPS Discord webhook URL (discord.com/api/webhooks/...)",
    })
    .optional()
);

/** All 28 Hyperion runtime environment variable names tracked in `.env.example`. */
export const HYPERION_RUNTIME_ENV_KEYS = [
  "HYPERION_EXECUTION_MODE",
  "HYPERION_EXECUTION_ROLE",
  "HYPERION_LIVE_ARM_TOKEN",
  "HYPERION_ADMIN_TOKEN",
  "ALPACA_API_KEY",
  "ALPACA_API_SECRET",
  "APCA_API_KEY_ID",
  "APCA_API_SECRET_KEY",
  "POLYGON_API_KEY",
  "MASSIVE_API_KEY",
  "TRADIER_API_KEY",
  "TRADIER_ACCESS_TOKEN",
  "TRADIER_ACCOUNT_ID",
  "ROBINHOOD_BEARER_TOKEN",
  "ROBINHOOD_AUTH_TOKEN",
  "ROBINHOOD_ACCOUNT_NUMBER",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "TURSO_DATABASE_URL",
  "TURSO_AUTH_TOKEN",
  "DATABASE_URL",
  "HYPERION_DB_HTTP_URL",
  "HYPERION_DB_HTTP_TOKEN",
  "HYPERION_CACHE_DIR",
  "DISCORD_WEBHOOK_URL",
  "SESSION_RECAP_PATH",
  "HYPERION_BASE_URL",
  "DAEMON_INTERVAL_MS",
] as const;

export const hyperionEnvSchema = z
  .object({
    NODE_ENV: z
      .preprocess(emptyToUndefined, z.enum(["development", "test", "production"]).optional()),

    // Execution Safety & Access Control
    HYPERION_EXECUTION_MODE: executionModeSchema,
    HYPERION_EXECUTION_ROLE: executionRoleSchema,
    HYPERION_LIVE_ARM_TOKEN: optionalNonEmptyString(),
    HYPERION_ADMIN_TOKEN: optionalNonEmptyString(),

    // Market Data & Historical Backtest Feeds
    ALPACA_API_KEY: optionalNonEmptyString(),
    ALPACA_API_SECRET: optionalNonEmptyString(),
    APCA_API_KEY_ID: optionalNonEmptyString(),
    APCA_API_SECRET_KEY: optionalNonEmptyString(),
    POLYGON_API_KEY: optionalNonEmptyString(),
    MASSIVE_API_KEY: optionalNonEmptyString(),
    TRADIER_API_KEY: optionalNonEmptyString(),

    // Broker Execution Adapters
    TRADIER_ACCESS_TOKEN: optionalNonEmptyString(),
    TRADIER_ACCOUNT_ID: optionalNonEmptyString(),
    ROBINHOOD_BEARER_TOKEN: optionalNonEmptyString(),
    ROBINHOOD_AUTH_TOKEN: optionalNonEmptyString(),
    ROBINHOOD_ACCOUNT_NUMBER: optionalNonEmptyString(),

    // Durable Persistence & Local Cache
    UPSTASH_REDIS_REST_URL: urlWithProtocols(["https:", "http:"], "Upstash Redis REST"),
    UPSTASH_REDIS_REST_TOKEN: optionalNonEmptyString(),
    TURSO_DATABASE_URL: urlWithProtocols(["libsql:", "https:", "http:"], "Turso / libSQL"),
    TURSO_AUTH_TOKEN: optionalNonEmptyString(),
    DATABASE_URL: urlWithProtocols(
      ["postgres:", "postgresql:", "libsql:", "https:", "http:"],
      "database"
    ),
    HYPERION_DB_HTTP_URL: urlWithProtocols(["https:", "http:"], "HTTP KV proxy"),
    HYPERION_DB_HTTP_TOKEN: optionalNonEmptyString(),
    HYPERION_CACHE_DIR: optionalNonEmptyString(),

    // Alerts, Session Recap & Background Daemons
    DISCORD_WEBHOOK_URL: discordWebhookUrlSchema,
    SESSION_RECAP_PATH: optionalNonEmptyString(),
    HYPERION_BASE_URL: urlWithProtocols(["https:", "http:"], "Hyperion base"),
    DAEMON_INTERVAL_MS: daemonIntervalMsSchema,
  })
  .superRefine((data, ctx) => {
    // 1. Live-Arm Safety Invariant
    if (data.HYPERION_EXECUTION_MODE === "LIVE") {
      if (!data.HYPERION_LIVE_ARM_TOKEN || data.HYPERION_LIVE_ARM_TOKEN.length < 16) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["HYPERION_LIVE_ARM_TOKEN"],
          message:
            "HYPERION_EXECUTION_MODE=LIVE requires HYPERION_LIVE_ARM_TOKEN with at least 16 characters.",
        });
      }

      const hasTradierBroker = Boolean(
        (data.TRADIER_ACCESS_TOKEN || data.TRADIER_API_KEY) && data.TRADIER_ACCOUNT_ID
      );
      const hasRobinhoodBroker = Boolean(
        data.ROBINHOOD_BEARER_TOKEN || data.ROBINHOOD_AUTH_TOKEN
      );
      if (!hasTradierBroker && !hasRobinhoodBroker) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["HYPERION_EXECUTION_MODE"],
          message:
            "HYPERION_EXECUTION_MODE=LIVE requires either Tradier (TRADIER_ACCESS_TOKEN/TRADIER_API_KEY + TRADIER_ACCOUNT_ID) or Robinhood (ROBINHOOD_BEARER_TOKEN/ROBINHOOD_AUTH_TOKEN) credentials.",
        });
      }
    }

    // 2. Upstash Redis URL/Token Pairing
    const hasUpstashUrl = Boolean(data.UPSTASH_REDIS_REST_URL);
    const hasUpstashToken = Boolean(data.UPSTASH_REDIS_REST_TOKEN);
    if (hasUpstashUrl !== hasUpstashToken) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasUpstashUrl ? "UPSTASH_REDIS_REST_TOKEN" : "UPSTASH_REDIS_REST_URL"],
        message: "UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN must be configured together.",
      });
    }

    // 3. Alpaca Key/Secret Pairing
    const hasAlpacaKey = Boolean(data.ALPACA_API_KEY || data.APCA_API_KEY_ID);
    const hasAlpacaSecret = Boolean(data.ALPACA_API_SECRET || data.APCA_API_SECRET_KEY);
    if (hasAlpacaKey !== hasAlpacaSecret) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [hasAlpacaKey ? "ALPACA_API_SECRET" : "ALPACA_API_KEY"],
        message:
          "Alpaca credentials require both an API key (ALPACA_API_KEY/APCA_API_KEY_ID) and secret (ALPACA_API_SECRET/APCA_API_SECRET_KEY).",
      });
    }

    // 4. Tradier Account Pairing
    if (data.TRADIER_ACCOUNT_ID && !(data.TRADIER_ACCESS_TOKEN || data.TRADIER_API_KEY)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["TRADIER_ACCESS_TOKEN"],
        message:
          "TRADIER_ACCOUNT_ID requires TRADIER_ACCESS_TOKEN or TRADIER_API_KEY to authenticate broker requests.",
      });
    }
  });

export type HyperionEnv = z.infer<typeof hyperionEnvSchema>;

export function formatEnvValidationErrors(error: z.ZodError): string {
  const details = error.issues.map((issue) => {
    const key = issue.path.length > 0 ? issue.path.join(".") : "ENV";
    return `  - ${key}: ${issue.message}`;
  });
  return `Hyperion environment validation failed:\n${details.join("\n")}`;
}

export function safeValidateEnv(
  rawEnv: Record<string, string | undefined> = process.env
): z.SafeParseReturnType<Record<string, unknown>, HyperionEnv> {
  return hyperionEnvSchema.safeParse(rawEnv);
}

/**
 * Validates environment configuration and throws an explicit, secret-redacted
 * error if any configured variable violates schema or live-arm invariants.
 */
export function validateEnv(
  rawEnv: Record<string, string | undefined> = process.env
): HyperionEnv {
  const parsed = hyperionEnvSchema.safeParse(rawEnv);
  if (!parsed.success) {
    throw new Error(formatEnvValidationErrors(parsed.error));
  }
  return parsed.data;
}
