import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DISCORD_DEDUP_TTL_MS,
  DiscordAlertDedupCache,
  MAX_DISCORD_DEDUP_ENTRIES,
  buildDiscordWebhookDispatchUrl,
  isValidDiscordWebhookUrl,
  sanitizeDiscordWebhookUrl,
} from "../discordWebhook";

test("isValidDiscordWebhookUrl accepts official Discord webhook URLs", () => {
  const validUrls = [
    "https://discord.com/api/webhooks/123456789012345678/abcDEF_123-xyz",
    "https://discordapp.com/api/webhooks/123456789012345678/token_with-dash",
    "https://ptb.discord.com/api/v10/webhooks/123456789012345678/AbCdEf0123456789_-",
    "https://canary.discord.com/api/webhooks/123456789012345678/token123/",
    "https://discord.com/api/webhooks/123456789012345678/abcDEF_123-xyz?wait=true",
    "https://discord.com/api/webhooks/123456789012345678/abcDEF_123-xyz?thread_id=987654321098765432",
  ];

  for (const url of validUrls) {
    assert.equal(isValidDiscordWebhookUrl(url), true, `Expected valid: ${url}`);
  }
});

test("isValidDiscordWebhookUrl rejects SSRF hosts, non-HTTPS, ports, credentials, fragments, unexpected queries, and malformed paths", () => {
  const invalidUrls = [
    "http://discord.com/api/webhooks/123456789012345678/abc123",
    "https://evil.example.com/api/webhooks/123456789012345678/abc123",
    "https://discord.com.evil.com/api/webhooks/123456789012345678/abc123",
    "https://127.0.0.1/api/webhooks/123456789012345678/abc123",
    "https://discord.com:8443/api/webhooks/123456789012345678/abc123",
    "https://user:pass@discord.com/api/webhooks/123456789012345678/abc123",
    "https://discord.com/api/webhooks/not-a-number/abc123",
    "https://discord.com/api/webhooks/123456789012345678/bad.token!",
    "https://discord.com/api/webhooks/123456789012345678/abc123/extra",
    "https://discord.com/api/webhooks/123456789012345678/abc123#fragment",
    "https://discord.com/api/webhooks/123456789012345678/abc123?foo=bar",
    "https://discord.com/api/webhooks/123456789012345678/abc123?thread_id=not-digits",
    "https://discord.com/api/webhooks/123456789012345678/abc123?wait=1",
    "https://discord.com/api/users/@me",
    "not-a-url",
    "",
  ];

  for (const url of invalidUrls) {
    assert.equal(isValidDiscordWebhookUrl(url), false, `Expected invalid: ${url}`);
  }
});

test("buildDiscordWebhookDispatchUrl strips unexpected params/fragments and sets wait=true via URL", () => {
  assert.equal(
    buildDiscordWebhookDispatchUrl(
      "https://discord.com/api/webhooks/123456789012345678/abc123?foo=bar&thread_id=55555#frag",
      { wait: true }
    ),
    "https://discord.com/api/webhooks/123456789012345678/abc123?thread_id=55555&wait=true"
  );
  assert.equal(
    buildDiscordWebhookDispatchUrl(
      "https://discord.com/api/webhooks/123456789012345678/abc123",
      { wait: true }
    ),
    "https://discord.com/api/webhooks/123456789012345678/abc123?wait=true"
  );
  assert.equal(
    buildDiscordWebhookDispatchUrl(
      "https://ptb.discord.com/api/v10/webhooks/123456789012345678/abc_123-XYZ?wait=false",
      { preserveWait: true }
    ),
    "https://ptb.discord.com/api/v10/webhooks/123456789012345678/abc_123-XYZ?wait=false"
  );
  assert.throws(
    () => buildDiscordWebhookDispatchUrl("https://evil.example.com/api/webhooks/123/abc"),
    /Disallowed Discord webhook host/
  );
  assert.throws(
    () => buildDiscordWebhookDispatchUrl("http://discord.com/api/webhooks/123/abc"),
    /Invalid Discord webhook URL/
  );
});

test("sanitizeDiscordWebhookUrl handles empty, valid, and invalid inputs", () => {
  assert.deepEqual(sanitizeDiscordWebhookUrl(undefined), { url: undefined, invalid: false });
  assert.deepEqual(sanitizeDiscordWebhookUrl(null), { url: undefined, invalid: false });
  assert.deepEqual(sanitizeDiscordWebhookUrl("   "), { url: undefined, invalid: false });
  assert.deepEqual(sanitizeDiscordWebhookUrl(123), { url: undefined, invalid: true });
  assert.deepEqual(
    sanitizeDiscordWebhookUrl("https://evil.com/api/webhooks/123/abc"),
    { url: undefined, invalid: true }
  );
  assert.deepEqual(
    sanitizeDiscordWebhookUrl("  https://discord.com/api/webhooks/123456789012345678/abc_123-XYZ  "),
    {
      url: "https://discord.com/api/webhooks/123456789012345678/abc_123-XYZ",
      invalid: false,
    }
  );
});

test("HYP-102: DiscordAlertDedupCache enforces 1-hour TTL expiration and 1024-entry BoundedMap cap", () => {
  const cache = new DiscordAlertDedupCache(MAX_DISCORD_DEDUP_ENTRIES, DISCORD_DEDUP_TTL_MS);
  const baseMs = 1_700_000_000_000;

  assert.equal(cache.isDuplicate("evt-1", baseMs), false);
  cache.record("evt-1", baseMs);
  assert.equal(cache.isDuplicate("evt-1", baseMs + 1000), true);
  assert.equal(cache.isDuplicate("evt-1", baseMs + DISCORD_DEDUP_TTL_MS - 1), true);

  // At/after 1-hour TTL, entry expires and is evicted immediately on lookup
  assert.equal(cache.isDuplicate("evt-1", baseMs + DISCORD_DEDUP_TTL_MS), false);
  assert.equal(cache.size, 0);

  // Recording a fresh event automatically prunes expired entries
  cache.record("evt-old-1", baseMs);
  cache.record("evt-old-2", baseMs + 10_000);
  assert.equal(cache.size, 2);
  cache.record("evt-fresh", baseMs + DISCORD_DEDUP_TTL_MS + 20_000);
  assert.equal(cache.size, 1);
  assert.equal(cache.isDuplicate("evt-old-1", baseMs + DISCORD_DEDUP_TTL_MS + 20_000), false);
  assert.equal(cache.isDuplicate("evt-fresh", baseMs + DISCORD_DEDUP_TTL_MS + 20_000), true);

  // BoundedMap cap at 1024 entries evicts oldest entries when exceeded
  const boundedCache = new DiscordAlertDedupCache(MAX_DISCORD_DEDUP_ENTRIES, DISCORD_DEDUP_TTL_MS);
  for (let i = 0; i < MAX_DISCORD_DEDUP_ENTRIES + 50; i++) {
    boundedCache.record(`evt-cap-${i}`, baseMs + i);
  }
  assert.equal(boundedCache.size, MAX_DISCORD_DEDUP_ENTRIES);
  assert.equal(boundedCache.isDuplicate("evt-cap-0", baseMs + 2000), false);
  assert.equal(boundedCache.isDuplicate("evt-cap-49", baseMs + 2000), false);
  assert.equal(boundedCache.isDuplicate("evt-cap-50", baseMs + 2000), true);
  assert.equal(
    boundedCache.isDuplicate(`evt-cap-${MAX_DISCORD_DEDUP_ENTRIES + 49}`, baseMs + 2000),
    true
  );
});
