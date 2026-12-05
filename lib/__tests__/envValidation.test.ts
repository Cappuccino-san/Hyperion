import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  HYPERION_RUNTIME_ENV_KEYS,
  safeValidateEnv,
  validateEnv,
} from "../env";

test("validateEnv defaults cleanly with zero secrets to PAPER_SHADOW and auto role", () => {
  const env = validateEnv({});
  assert.equal(env.HYPERION_EXECUTION_MODE, "PAPER_SHADOW");
  assert.equal(env.HYPERION_EXECUTION_ROLE, "auto");
  assert.equal(env.HYPERION_LIVE_ARM_TOKEN, undefined);
  assert.equal(env.DISCORD_WEBHOOK_URL, undefined);
});

test("validateEnv normalizes blank/whitespace optional vars to undefined", () => {
  const env = validateEnv({
    HYPERION_EXECUTION_MODE: "  paper_shadow ",
    HYPERION_EXECUTION_ROLE: " LEADER ",
    DISCORD_WEBHOOK_URL: "   ",
    UPSTASH_REDIS_REST_URL: "",
    UPSTASH_REDIS_REST_TOKEN: "   ",
    DAEMON_INTERVAL_MS: "",
  });
  assert.equal(env.HYPERION_EXECUTION_MODE, "PAPER_SHADOW");
  assert.equal(env.HYPERION_EXECUTION_ROLE, "leader");
  assert.equal(env.DISCORD_WEBHOOK_URL, undefined);
  assert.equal(env.DAEMON_INTERVAL_MS, undefined);
});

test("validateEnv fails fast when LIVE mode lacks >=16-char arm token or broker credentials", () => {
  const missingArm = safeValidateEnv({
    HYPERION_EXECUTION_MODE: "LIVE",
    HYPERION_LIVE_ARM_TOKEN: "short-token",
    ROBINHOOD_BEARER_TOKEN: "rh_placeholder_token",
  });
  assert.equal(missingArm.success, false);

  const missingBroker = safeValidateEnv({
    HYPERION_EXECUTION_MODE: "LIVE",
    HYPERION_LIVE_ARM_TOKEN: "hyperion-live-arm-placeholder",
  });
  assert.equal(missingBroker.success, false);

  const armed = validateEnv({
    HYPERION_EXECUTION_MODE: "LIVE",
    HYPERION_LIVE_ARM_TOKEN: "hyperion-live-arm-placeholder",
    TRADIER_ACCESS_TOKEN: "tradier-placeholder-token",
    TRADIER_ACCOUNT_ID: "VA00000001",
  });
  assert.equal(armed.HYPERION_EXECUTION_MODE, "LIVE");
});

test("validateEnv rejects malformed DB/Redis/Discord URLs and partial paired credentials", () => {
  assert.throws(
    () =>
      validateEnv({
        DATABASE_URL: "ftp://invalid-db-host/hyperion",
      }),
    /DATABASE_URL/
  );

  assert.throws(
    () =>
      validateEnv({
        UPSTASH_REDIS_REST_URL: "https://example.upstash.io",
      }),
    /UPSTASH_REDIS_REST_TOKEN/
  );

  assert.throws(
    () =>
      validateEnv({
        ALPACA_API_KEY: "alpaca-placeholder-key",
      }),
    /ALPACA_API_SECRET/
  );

  assert.throws(
    () =>
      validateEnv({
        TRADIER_ACCOUNT_ID: "VA00000001",
      }),
    /TRADIER_ACCESS_TOKEN/
  );

  assert.throws(
    () =>
      validateEnv({
        DISCORD_WEBHOOK_URL: "https://evil.example.com/api/webhooks/123/abc",
      }),
    /DISCORD_WEBHOOK_URL/
  );

  assert.throws(
    () =>
      validateEnv({
        DAEMON_INTERVAL_MS: "250",
      }),
    /DAEMON_INTERVAL_MS/
  );
});

test("validateEnv accepts valid full configuration across all 28 runtime keys", () => {
  const env = validateEnv({
    HYPERION_EXECUTION_MODE: "PAPER_SHADOW",
    HYPERION_EXECUTION_ROLE: "leader",
    HYPERION_LIVE_ARM_TOKEN: "hyperion-live-arm-placeholder",
    HYPERION_ADMIN_TOKEN: "hyperion-admin-placeholder",
    ALPACA_API_KEY: "alpaca-key-placeholder",
    ALPACA_API_SECRET: "alpaca-secret-placeholder",
    APCA_API_KEY_ID: "apca-key-placeholder",
    APCA_API_SECRET_KEY: "apca-secret-placeholder",
    POLYGON_API_KEY: "polygon-key-placeholder",
    MASSIVE_API_KEY: "massive-key-placeholder",
    TRADIER_API_KEY: "tradier-api-placeholder",
    TRADIER_ACCESS_TOKEN: "tradier-access-placeholder",
    TRADIER_ACCOUNT_ID: "VA00000001",
    ROBINHOOD_BEARER_TOKEN: "rh-bearer-placeholder",
    ROBINHOOD_AUTH_TOKEN: "rh-auth-placeholder",
    ROBINHOOD_ACCOUNT_NUMBER: "RH00000001",
    UPSTASH_REDIS_REST_URL: "https://example-redis.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "upstash-token-placeholder",
    TURSO_DATABASE_URL: "libsql://example-db.turso.io",
    TURSO_AUTH_TOKEN: "turso-token-placeholder",
    DATABASE_URL: "postgresql://user:pass@localhost:5432/hyperion",
    HYPERION_DB_HTTP_URL: "https://kv.example.internal/store",
    HYPERION_DB_HTTP_TOKEN: "http-kv-token-placeholder",
    HYPERION_CACHE_DIR: "./.cache",
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/111111111111111111/dummy_test_token",
    SESSION_RECAP_PATH: "./.cache/recaps",
    HYPERION_BASE_URL: "http://127.0.0.1:3000",
    DAEMON_INTERVAL_MS: "900000",
  });

  assert.equal(env.DAEMON_INTERVAL_MS, 900000);
  assert.equal(env.TURSO_DATABASE_URL, "libsql://example-db.turso.io");
  assert.equal(env.HYPERION_CACHE_DIR, "./.cache");
});

test(".env.example defines 100% of HYPERION_RUNTIME_ENV_KEYS with zero drift and passes validateEnv", () => {
  const envExamplePath = path.resolve(process.cwd(), ".env.example");
  const raw = fs.readFileSync(envExamplePath, "utf-8");
  const parsedMap: Record<string, string> = {};

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    parsedMap[key] = val;
  }

  for (const key of HYPERION_RUNTIME_ENV_KEYS) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(parsedMap, key),
      `Missing key ${key} in .env.example`
    );
  }

  assert.equal(HYPERION_RUNTIME_ENV_KEYS.length, 28);
  const validated = validateEnv(parsedMap);
  assert.equal(validated.HYPERION_EXECUTION_MODE, "PAPER_SHADOW");
  assert.equal(validated.HYPERION_EXECUTION_ROLE, "leader");
});
