import { describe, expect, it } from "vitest";
import twilio from "twilio";
import { CallGuard } from "../src/call-guard.js";
import { loadConfig } from "../src/config.js";
import { testConfig } from "./test-helpers.js";

const AUTH = "test_auth_token_0123456789abcdef";

function signedGuard(now?: () => number) {
  const config = testConfig({ twilioAuthToken: AUTH, verifyTwilioSignature: true, publicBaseUrl: "https://crewline.example.com" });
  return { config, guard: new CallGuard(config, now) };
}

describe("Twilio signature validation", () => {
  it("accepts correctly signed webhooks and rejects tampered or unsigned ones", () => {
    const { guard } = signedGuard();
    const url = "https://crewline.example.com/twiml";
    const params = { From: "+15550100001", CallSid: "CA123" };
    const sig = twilio.getExpectedTwilioSignature(AUTH, url, params);
    expect(guard.verifyWebhook(sig, url, params)).toBe(true);
    expect(guard.verifyWebhook(sig, url, { ...params, From: "+15550109999" })).toBe(false);
    expect(guard.verifyWebhook(undefined, url, params)).toBe(false);
  });

  it("validates the WebSocket upgrade against the wss:// URL (and https:// form)", () => {
    const { guard } = signedGuard();
    expect(guard.verifyWebSocket(twilio.getExpectedTwilioSignature(AUTH, "wss://crewline.example.com/ws", {}), "/ws")).toBe(true);
    expect(guard.verifyWebSocket(twilio.getExpectedTwilioSignature(AUTH, "https://crewline.example.com/ws", {}), "/ws")).toBe(true);
    expect(guard.verifyWebSocket(twilio.getExpectedTwilioSignature("wrong", "wss://crewline.example.com/ws", {}), "/ws")).toBe(false);
    expect(guard.verifyWebSocket(undefined, "/ws")).toBe(false);
    const relaxed = new CallGuard(testConfig({ twilioAuthToken: AUTH, verifyTwilioSignature: true, verifyWsSignature: false }));
    expect(relaxed.verifyWebSocket(undefined, "/ws")).toBe(true);
    expect(relaxed.verifyWebhook(undefined, "https://x/twiml", {})).toBe(false);
  });

  it("is off only when no auth token is configured, and production refuses to start without one", () => {
    const guard = new CallGuard(testConfig());
    expect(guard.verifyWebhook(undefined, "http://x/twiml", {})).toBe(true);
    expect(() => loadConfig({ NODE_ENV: "production", PUBLIC_BASE_URL: "https://x", CALLER_HASH_SALT: "s" })).toThrow(/TWILIO_AUTH_TOKEN/);
    expect(() => loadConfig({ NODE_ENV: "production", TWILIO_AUTH_TOKEN: "t", SKIP_TWILIO_SIGNATURE: "true", PUBLIC_BASE_URL: "https://x", CALLER_HASH_SALT: "s" })).toThrow(/SKIP_TWILIO_SIGNATURE/);
  });
});

describe("daily call limits", () => {
  it("allows 5 calls per number per day, then refuses", () => {
    const { guard } = signedGuard();
    for (let i = 0; i < 5; i++) expect(guard.admitCall("+15550100002").allowed).toBe(true);
    expect(guard.admitCall("+15550100002")).toEqual({ allowed: false, reason: "caller-daily-limit" });
    expect(guard.admitCall("+15550100003").allowed).toBe(true);
  });

  it("withheld numbers share one smaller bucket", () => {
    const { guard, config } = signedGuard();
    for (let i = 0; i < config.maxAnonymousCallsPerDay; i++) expect(guard.admitCall(i % 2 ? "Anonymous" : "+266696687").allowed).toBe(true);
    expect(guard.admitCall(undefined).allowed).toBe(false);
  });

  it("crew numbers are not capped per caller, but the line cap still applies", () => {
    const config = testConfig({ crewNumbers: ["+15550100001"], maxCallsPerDay: 7 });
    const guard = new CallGuard(config);
    for (let i = 0; i < 7; i++) expect(guard.admitCall("+15550100001").allowed).toBe(true);
    expect(guard.admitCall("+15550100001")).toEqual({ allowed: false, reason: "line-daily-limit" });
  });

  it("counts reset the next day", () => {
    let now = Date.parse("2026-12-04T18:00:00Z");
    const { guard } = signedGuard(() => now);
    for (let i = 0; i < 5; i++) guard.admitCall("+15550100002");
    expect(guard.admitCall("+15550100002").allowed).toBe(false);
    now = Date.parse("2026-12-05T18:00:00Z");
    expect(guard.admitCall("+15550100002").allowed).toBe(true);
  });
});

describe("usage-trigger pause switch", () => {
  it("a daily trigger pauses the line until the next day; duplicates are ignored", () => {
    let now = Date.parse("2026-12-04T18:00:00Z");
    const { guard } = signedGuard(() => now);
    const alert = { UsageCategory: "totalprice", TriggerBy: "price", TriggerValue: "5", CurrentValue: "5.12", Recurring: "daily", IdempotencyToken: "abc" };
    expect(guard.pauseFromAlert(alert)).toBe(true);
    expect(guard.pauseFromAlert(alert)).toBe(false);
    expect(guard.admitCall("+15550100002")).toEqual({ allowed: false, reason: "paused" });
    now = Date.parse("2026-12-05T18:00:00Z");
    expect(guard.paused).toBe(false);
  });

  it("a monthly trigger stays paused across days", () => {
    let now = Date.parse("2026-12-04T18:00:00Z");
    const { guard } = signedGuard(() => now);
    guard.pauseFromAlert({ UsageCategory: "totalprice", Recurring: "monthly", IdempotencyToken: "m1" });
    now = Date.parse("2026-12-06T18:00:00Z");
    expect(guard.paused).toBe(true);
  });
});

describe("session tokens", () => {
  it("are single-use, expire after 2 minutes, and are bound to the CallSid", () => {
    let now = 1_000_000;
    const { guard } = signedGuard(() => now);
    const grant = { callerKey: "k", callerMasked: "***0001", isCrew: false, greeting: "hi", callSid: "CA1" };
    const t1 = guard.issueSessionToken(grant);
    expect(guard.consumeSessionToken(t1, "CA1")?.callerKey).toBe("k");
    expect(guard.consumeSessionToken(t1, "CA1")).toBeUndefined();
    const t2 = guard.issueSessionToken(grant);
    expect(guard.consumeSessionToken(t2, "CA-other")).toBeUndefined();
    const t3 = guard.issueSessionToken(grant);
    now += 121_000;
    expect(guard.consumeSessionToken(t3, "CA1")).toBeUndefined();
    expect(guard.consumeSessionToken("made-up", "CA1")).toBeUndefined();
  });
});

describe("caller identity", () => {
  it("hashes numbers with a salt and only ever shows the last 4 digits", () => {
    const { guard } = signedGuard();
    const key = guard.callerKey("+15550100001");
    expect(key).toMatch(/^[0-9a-f]{16}$/);
    expect(key).not.toContain("5550100001");
    expect(guard.callerKey("+15550100001")).toBe(key);
    expect(guard.mask("+15550100001")).toBe("***0001");
    expect(guard.callerKey("Anonymous")).toBe("anonymous");
  });
});
