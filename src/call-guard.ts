import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import twilio from "twilio";
import type { AppConfig } from "./config.js";
import { todayIn } from "./job-store.js";

export interface SessionGrant {
  callerKey: string;
  callerMasked: string;
  isCrew: boolean;
  greeting: string;
  callSid?: string;
  expiresAt: number;
}

interface GuardState {
  date: string;
  total: number;
  perCaller: Record<string, number>;
  paused: boolean;
  pausedReason: string;
  /** "next-day" pauses lift automatically at midnight (daily triggers); "manual" pauses stay until the file is edited. */
  pauseUntil: "next-day" | "manual";
  seenAlertTokens: string[];
}

export type AdmitResult = { allowed: true } | { allowed: false; reason: "paused" | "line-daily-limit" | "caller-daily-limit" };

const TOKEN_TTL_MS = 2 * 60 * 1000;

/**
 * Everything that keeps a public demo number from being abused (design.md D6):
 * Twilio signature checks, one-time session tokens for the WebSocket, per-caller and
 * per-line daily call caps, and a pause switch flipped by usage-trigger alerts.
 */
export class CallGuard {
  private readonly file: string;
  private state: GuardState;
  private readonly tokens = new Map<string, SessionGrant>();

  constructor(private readonly config: AppConfig, private readonly now: () => number = Date.now) {
    const dir = path.join(config.dataDir, "runtime");
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "guard.json");
    this.state = fs.existsSync(this.file) ? (JSON.parse(fs.readFileSync(this.file, "utf8")) as GuardState) : this.fresh();
    this.rollDay();
  }

  // --- identity -------------------------------------------------------------

  isAnonymous(from: string | undefined): boolean {
    if (!from) return true;
    if (/anonymous|restricted|unknown|private|unavailable/i.test(from)) return true;
    // Twilio reports some withheld caller IDs as +266696687 ("ANONYMOUS" on a keypad).
    if (from === "+266696687") return true;
    return !/^\+?[0-9]{6,15}$/.test(from);
  }

  callerKey(from: string | undefined): string {
    if (this.isAnonymous(from)) return "anonymous";
    return crypto.createHash("sha256").update(`${this.config.callerHashSalt}:${from}`).digest("hex").slice(0, 16);
  }

  mask(from: string | undefined): string {
    if (this.isAnonymous(from)) return "anonymous";
    return `***${from!.slice(-4)}`;
  }

  isCrew(from: string | undefined): boolean {
    return !!from && this.config.crewNumbers.includes(from);
  }

  // --- daily limits ------------------------------------------------------------

  /** Check limits for a new inbound call and count it if allowed. */
  admitCall(from: string | undefined): AdmitResult {
    this.rollDay();
    if (this.state.paused) return { allowed: false, reason: "paused" };
    if (this.state.total >= this.config.maxCallsPerDay) return { allowed: false, reason: "line-daily-limit" };
    const key = this.callerKey(from);
    const limit = key === "anonymous" ? this.config.maxAnonymousCallsPerDay : this.config.maxCallsPerCallerPerDay;
    const used = this.state.perCaller[key] ?? 0;
    if (!this.isCrew(from) && used >= limit) return { allowed: false, reason: "caller-daily-limit" };
    this.state.total += 1;
    this.state.perCaller[key] = used + 1;
    this.persist();
    return { allowed: true };
  }

  // --- pause switch ------------------------------------------------------------

  get paused(): boolean {
    this.rollDay();
    return this.state.paused;
  }

  get stats(): { date: string; total: number; paused: boolean; pausedReason: string } {
    this.rollDay();
    return { date: this.state.date, total: this.state.total, paused: this.state.paused, pausedReason: this.state.pausedReason };
  }

  /**
   * Usage-trigger callback. Returns false for a duplicate delivery (same IdempotencyToken).
   * Daily triggers pause until midnight; monthly/all-time triggers pause until someone resumes by hand.
   */
  pauseFromAlert(params: Record<string, string>): boolean {
    const token = params.IdempotencyToken ?? "";
    if (token && this.state.seenAlertTokens.includes(token)) return false;
    if (token) this.state.seenAlertTokens = [...this.state.seenAlertTokens.slice(-50), token];
    this.state.paused = true;
    this.state.pauseUntil = params.Recurring === "daily" ? "next-day" : "manual";
    this.state.pausedReason = `usage trigger ${params.UsageCategory ?? "?"} ${params.TriggerBy ?? ""} reached ${params.CurrentValue ?? "?"} (limit ${params.TriggerValue ?? "?"})`;
    this.persist();
    return true;
  }

  // --- session tokens for the WebSocket -----------------------------------------

  issueSessionToken(grant: Omit<SessionGrant, "expiresAt">): string {
    const token = crypto.randomBytes(18).toString("base64url");
    this.tokens.set(token, { ...grant, expiresAt: this.now() + TOKEN_TTL_MS });
    for (const [t, g] of this.tokens) if (g.expiresAt < this.now()) this.tokens.delete(t);
    return token;
  }

  /** One-time use. Rejects unknown, expired, reused tokens and tokens issued for another CallSid. */
  consumeSessionToken(token: string | undefined, callSid?: string): SessionGrant | undefined {
    if (!token) return undefined;
    const grant = this.tokens.get(token);
    if (!grant) return undefined;
    this.tokens.delete(token);
    if (grant.expiresAt < this.now()) return undefined;
    if (grant.callSid && callSid && grant.callSid !== callSid) return undefined;
    return grant;
  }

  // --- Twilio request signatures --------------------------------------------------

  /** Validate X-Twilio-Signature for an HTTP webhook. `url` must be the full public URL incl. query string. */
  verifyWebhook(signature: string | undefined, url: string, params: Record<string, unknown>): boolean {
    if (!this.config.verifyTwilioSignature) return true;
    if (!signature) return false;
    return twilio.validateRequest(this.config.twilioAuthToken, signature, url, params ?? {});
  }

  /**
   * Validate X-Twilio-Signature on the WebSocket upgrade. The signed URL is the wss:// URL
   * from TwiML; we also accept the https:// form in case the signer normalises the scheme.
   */
  verifyWebSocket(signature: string | undefined, pathWithQuery: string): boolean {
    if (!this.config.verifyTwilioSignature || !this.config.verifyWsSignature) return true;
    if (!signature) return false;
    const base = this.config.publicBaseUrl;
    const candidates = [base.replace(/^http/, "ws") + pathWithQuery, base + pathWithQuery];
    return candidates.some((url) => twilio.validateRequest(this.config.twilioAuthToken, signature, url, {}));
  }

  // --- persistence ----------------------------------------------------------------

  private fresh(): GuardState {
    return { date: todayIn(this.config.timezone, new Date(this.now())), total: 0, perCaller: {}, paused: false, pausedReason: "", pauseUntil: "next-day", seenAlertTokens: [] };
  }

  private rollDay() {
    const today = todayIn(this.config.timezone, new Date(this.now()));
    if (this.state.date === today) return;
    const keepPause = this.state.paused && this.state.pauseUntil === "manual";
    this.state = { ...this.fresh(), paused: keepPause, pausedReason: keepPause ? this.state.pausedReason : "", pauseUntil: keepPause ? "manual" : "next-day", seenAlertTokens: this.state.seenAlertTokens };
    this.persist();
  }

  private persist() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }
}
