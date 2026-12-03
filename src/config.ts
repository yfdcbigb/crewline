import path from "node:path";

/** All runtime settings. Every value comes from the environment (see .env.example). */
export interface AppConfig {
  port: number;
  host: string;
  /** Public https base URL Twilio uses to reach this server, e.g. https://abc.ngrok.app */
  publicBaseUrl: string;
  production: boolean;

  twilioAuthToken: string;
  /** When false, X-Twilio-Signature is not checked. Only allowed outside production. */
  verifyTwilioSignature: boolean;
  /** Check X-Twilio-Signature on the WebSocket upgrade too. The one-time session token protects the socket either way. */
  verifyWsSignature: boolean;
  twilioPhoneNumber: string;
  dispatcherNumber: string;
  crewNumbers: string[];

  llmProvider: "anthropic" | "offline";
  anthropicApiKey: string;
  anthropicModel: string;
  maxTokensPerReply: number;

  ttsProvider: string;
  ttsVoice: string;
  interruptSensitivity: string;
  sayVoice: string;

  maxCallsPerCallerPerDay: number;
  maxAnonymousCallsPerDay: number;
  maxCallsPerDay: number;
  maxCallSeconds: number;
  maxLlmTurnsPerCall: number;

  timezone: string;
  demoClock: string;
  dataDir: string;
  seedDir: string;
  logDir: string;
  callerHashSalt: string;
  dashboardToken: string;
  logTranscripts: boolean;
  /** Lets the local simulator pick test-only profiles (e.g. tool subsets). Never enable in production. */
  allowSimProfiles: boolean;
  /** Delay between offline-brain words, ms (makes local interrupt tests realistic). */
  offlineWordDelayMs: number;
}

function int(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${key} must be a non-negative integer, got "${raw}"`);
  return n;
}

function bool(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<AppConfig> = {}): AppConfig {
  const production = env.NODE_ENV === "production";
  const twilioAuthToken = env.TWILIO_AUTH_TOKEN ?? "";
  const anthropicApiKey = env.ANTHROPIC_API_KEY ?? "";
  const port = int(env, "PORT", 8080);

  const requestedProvider = (env.LLM_PROVIDER ?? "auto").toLowerCase();
  let llmProvider: AppConfig["llmProvider"];
  if (requestedProvider === "anthropic") llmProvider = "anthropic";
  else if (requestedProvider === "offline") llmProvider = "offline";
  else llmProvider = anthropicApiKey ? "anthropic" : "offline";

  const dataDir = path.resolve(env.DATA_DIR ?? "data");
  const config: AppConfig = {
    port,
    host: env.HOST ?? "0.0.0.0",
    publicBaseUrl: (env.PUBLIC_BASE_URL ?? `http://localhost:${port}`).replace(/\/+$/, ""),
    production,
    twilioAuthToken,
    verifyTwilioSignature: twilioAuthToken ? !bool(env, "SKIP_TWILIO_SIGNATURE", false) : false,
    verifyWsSignature: bool(env, "VERIFY_WS_SIGNATURE", true),
    twilioPhoneNumber: env.TWILIO_PHONE_NUMBER ?? "",
    dispatcherNumber: env.DISPATCHER_NUMBER ?? "",
    crewNumbers: (env.CREW_NUMBERS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    llmProvider,
    anthropicApiKey,
    anthropicModel: env.ANTHROPIC_MODEL || "claude-haiku-5-5",
    maxTokensPerReply: int(env, "MAX_TOKENS_PER_REPLY", 300),
    ttsProvider: env.TTS_PROVIDER ?? "",
    ttsVoice: env.TTS_VOICE ?? "",
    interruptSensitivity: env.INTERRUPT_SENSITIVITY ?? "high",
    sayVoice: env.SAY_VOICE ?? "",
    maxCallsPerCallerPerDay: int(env, "MAX_CALLS_PER_CALLER_PER_DAY", 5),
    maxAnonymousCallsPerDay: int(env, "MAX_ANONYMOUS_CALLS_PER_DAY", 10),
    maxCallsPerDay: int(env, "MAX_CALLS_PER_DAY", 150),
    maxCallSeconds: int(env, "MAX_CALL_SECONDS", 240),
    maxLlmTurnsPerCall: int(env, "MAX_LLM_TURNS_PER_CALL", 30),
    timezone: env.DEMO_TIMEZONE ?? "America/Chicago",
    demoClock: env.DEMO_CLOCK ?? "11:15",
    dataDir,
    seedDir: path.resolve(env.SEED_DIR ?? path.join(dataDir, "seed")),
    logDir: path.resolve(env.LOG_DIR ?? "logs"),
    callerHashSalt: env.CALLER_HASH_SALT ?? "crewline-dev-salt",
    dashboardToken: env.DASHBOARD_TOKEN ?? "",
    logTranscripts: bool(env, "LOG_TRANSCRIPTS", false),
    allowSimProfiles: bool(env, "ALLOW_SIM_PROFILES", false),
    offlineWordDelayMs: int(env, "OFFLINE_WORD_DELAY_MS", 0),
    ...overrides,
  };

  if (!/^\d{2}:\d{2}$/.test(config.demoClock)) throw new Error(`DEMO_CLOCK must be HH:MM, got "${config.demoClock}"`);
  if (config.production) {
    if (!config.twilioAuthToken) throw new Error("TWILIO_AUTH_TOKEN is required in production (signature validation).");
    if (!config.verifyTwilioSignature) throw new Error("SKIP_TWILIO_SIGNATURE is not allowed in production.");
    if (config.allowSimProfiles) throw new Error("ALLOW_SIM_PROFILES is not allowed in production.");
    if (!config.publicBaseUrl.startsWith("https://")) throw new Error("PUBLIC_BASE_URL must be https:// in production.");
    if (config.callerHashSalt === "crewline-dev-salt") throw new Error("Set CALLER_HASH_SALT in production.");
  }
  if (config.llmProvider === "anthropic" && !config.anthropicApiKey) {
    throw new Error("LLM_PROVIDER=anthropic but ANTHROPIC_API_KEY is empty.");
  }
  return config;
}

/** wss:// URL of the ConversationRelay socket derived from the public base URL. */
export function websocketUrl(config: AppConfig): string {
  return config.publicBaseUrl.replace(/^http/, "ws") + "/ws";
}
