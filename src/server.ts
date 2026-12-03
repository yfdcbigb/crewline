import path from "node:path";
import { pathToFileURL } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyFormBody from "@fastify/formbody";
import fastifyWebsocket from "@fastify/websocket";
import { loadConfig, websocketUrl, type AppConfig } from "./config.js";
import { JobStore } from "./job-store.js";
import { CallerMemoryStore } from "./caller-memory.js";
import { CallGuard } from "./call-guard.js";
import { JsonlMetrics, readMetrics, summarizeMetrics, type MetricsSink } from "./call-metrics.js";
import { AnthropicLlm, type LlmClient } from "./llm.js";
import { OfflineLlm } from "./llm-offline.js";
import { RelaySession, type HandoffData } from "./relay-session.js";
import { buildGreeting } from "./agent-prompt.js";
import { FAILURE_LINES, whisperText } from "./field-tools.js";
import { conversationRelayTwiml, dialDispatcherTwiml, emptyTwiml, sayAndHangup, whisperTwiml } from "./twiml.js";
import { renderDashboard } from "./dashboard.js";

export interface AppContext {
  app: FastifyInstance;
  config: AppConfig;
  store: JobStore;
  memory: CallerMemoryStore;
  guard: CallGuard;
  metrics: MetricsSink & { file?: string };
  llm: LlmClient;
}

export function createLlm(config: AppConfig): LlmClient {
  return config.llmProvider === "anthropic" ? new AnthropicLlm(config.anthropicApiKey, config.anthropicModel) : new OfflineLlm(config.offlineWordDelayMs);
}

export async function buildServer(config: AppConfig, opts: { llm?: LlmClient; metrics?: MetricsSink; logger?: boolean } = {}): Promise<AppContext> {
  const runtimeDir = path.join(config.dataDir, "runtime");
  const store = new JobStore({ seedDir: config.seedDir, runtimeDir, timezone: config.timezone, demoClock: config.demoClock });
  const memory = new CallerMemoryStore(runtimeDir);
  const guard = new CallGuard(config);
  const metrics = opts.metrics ?? new JsonlMetrics(config.logDir);
  const llm = opts.llm ?? createLlm(config);

  const app = Fastify({ logger: opts.logger === false ? false : { level: process.env.LOG_LEVEL ?? "info" }, trustProxy: true });
  await app.register(fastifyFormBody);
  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } });

  const sayVoice = config.sayVoice;
  const xmlReply = (reply: FastifyReply, body: string) => reply.type("text/xml").send(body);

  /** Reject requests that are not signed by Twilio (when an auth token is configured). */
  const twilioOnly = async (req: FastifyRequest, reply: FastifyReply) => {
    const sig = req.headers["x-twilio-signature"];
    const params = req.method === "POST" && req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    if (!guard.verifyWebhook(typeof sig === "string" ? sig : undefined, config.publicBaseUrl + req.url, params)) {
      req.log.warn({ url: req.url }, "rejected request with invalid Twilio signature");
      return reply.code(403).send("invalid signature");
    }
  };

  const params = (req: FastifyRequest): Record<string, string> =>
    ({ ...((req.query as Record<string, string>) ?? {}), ...((req.body as Record<string, string>) ?? {}) });

  // 1) Incoming call webhook -> ConversationRelay TwiML with a personalised greeting.
  const twimlHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const p = params(req);
    const from = p.From;
    const admit = guard.admitCall(from);
    if (!admit.allowed) {
      const lines = {
        paused: "This demo line is paused for today. Please try again tomorrow.",
        "line-daily-limit": "This demo line has reached its call limit for today. Please try again tomorrow.",
        "caller-daily-limit": `You've reached today's limit of ${config.maxCallsPerCallerPerDay} demo calls from this number. Please try again tomorrow.`,
      } as const;
      req.log.info({ reason: admit.reason, caller: guard.mask(from) }, "call refused");
      return xmlReply(reply, sayAndHangup(lines[admit.reason], sayVoice));
    }
    const key = guard.callerKey(from);
    const masked = guard.mask(from);
    const tenant = store.getTenant(key, masked);
    const greeting = buildGreeting(tenant, memory.get(key));
    const sessionToken = guard.issueSessionToken({ callerKey: key, callerMasked: masked, isCrew: guard.isCrew(from), greeting, callSid: p.CallSid });
    const extra: Record<string, string> = {};
    if (config.allowSimProfiles && p.simProfile) extra.simProfile = p.simProfile;
    req.log.info({ caller: masked, callSid: p.CallSid }, "call admitted");
    return xmlReply(
      reply,
      conversationRelayTwiml({
        wsUrl: websocketUrl(config),
        actionUrl: `${config.publicBaseUrl}/connect-action`,
        greeting,
        sessionToken,
        ttsProvider: config.ttsProvider,
        voice: config.ttsVoice,
        interruptSensitivity: config.interruptSensitivity,
        extraParameters: extra,
      }),
    );
  };
  app.post("/twiml", { preHandler: twilioOnly }, twimlHandler);
  app.get("/twiml", { preHandler: twilioOnly }, twimlHandler);

  // 2) ConversationRelay session ended -> hand off, say goodbye, or do nothing.
  app.post("/connect-action", { preHandler: twilioOnly }, async (req, reply) => {
    const p = params(req);
    let data: HandoffData | undefined;
    try {
      data = p.HandoffData ? (JSON.parse(p.HandoffData) as HandoffData) : undefined;
    } catch {
      data = undefined;
    }
    req.log.info({ sessionStatus: p.SessionStatus, reason: data?.reasonCode, error: p.ErrorCode }, "relay session ended");
    if (data?.reasonCode === "live-agent-handoff" && data.tenantKey && data.ticketId) {
      const tenant = store.peekTenant(data.tenantKey);
      const handoff = tenant?.handoffs.find((h) => h.ticket_id === data!.ticketId);
      if (tenant && handoff) {
        const canDial = !!data.isCrew && !!config.dispatcherNumber && !!config.twilioPhoneNumber;
        if (canDial) {
          handoff.dialed_dispatcher = true;
          store.save(tenant);
          const q = `tenant=${encodeURIComponent(tenant.key)}&ticket=${encodeURIComponent(handoff.ticket_id)}`;
          return xmlReply(
            reply,
            dialDispatcherTwiml({
              intro: "Connecting you to dispatch.",
              dispatcherNumber: config.dispatcherNumber,
              callerId: config.twilioPhoneNumber,
              whisperUrl: `${config.publicBaseUrl}/whisper?${q}`,
              dialActionUrl: `${config.publicBaseUrl}/dial-result?${q}`,
              voice: sayVoice,
            }),
          );
        }
        return xmlReply(
          reply,
          sayAndHangup(
            `I've posted ticket ${handoff.ticket_id} to the dispatch board with everything we covered. On this demo line nobody gets dialed, so a dispatcher would call you back. Bye for now.`,
            sayVoice,
          ),
        );
      }
    }
    if (data?.reasonCode === "time-limit") {
      const minutes = Math.round(config.maxCallSeconds / 60);
      return xmlReply(reply, sayAndHangup(`That's the ${minutes} minute limit for this demo line. Everything's saved. Bye!`, sayVoice));
    }
    if (data?.reasonCode === "turn-limit") return xmlReply(reply, sayAndHangup("Bye for now.", sayVoice));
    if (p.ErrorCode) return xmlReply(reply, sayAndHangup("Sorry, the line had a problem. Please call back in a minute.", sayVoice));
    return xmlReply(reply, emptyTwiml());
  });

  // 3) Whisper played to the dispatcher before bridging, and the result of that dial.
  app.post("/whisper", { preHandler: twilioOnly }, async (req, reply) => {
    const p = params(req);
    const handoff = store.peekTenant(p.tenant ?? "")?.handoffs.find((h) => h.ticket_id === p.ticket);
    return xmlReply(reply, whisperTwiml(handoff ? whisperText(handoff) : "Crewline transfer. Ticket details are on the dispatch board.", sayVoice));
  });
  app.post("/dial-result", { preHandler: twilioOnly }, async (req, reply) => {
    const p = params(req);
    if (p.DialCallStatus === "completed") return xmlReply(reply, emptyTwiml());
    return xmlReply(reply, sayAndHangup(FAILURE_LINES.dispatchNoAnswer(p.ticket ?? "on the board"), sayVoice));
  });

  // 4) Twilio Usage Trigger callback -> pause the line.
  app.post("/usage-alert", { preHandler: twilioOnly }, async (req, reply) => {
    const p = params(req);
    const fresh = guard.pauseFromAlert(p);
    req.log.warn({ category: p.UsageCategory, value: p.CurrentValue, trigger: p.TriggerValue, duplicate: !fresh }, "usage trigger fired; line paused");
    return reply.send({ paused: true });
  });

  // 5) Dispatch board (read-only, masked numbers).
  app.get("/dashboard", async (req, reply) => {
    if (config.dashboardToken && (req.query as Record<string, string>).token !== config.dashboardToken) return reply.code(401).send("token required");
    const file = (metrics as { file?: string }).file;
    const summary = summarizeMetrics(file ? readMetrics(file) : []);
    return reply.type("text/html").send(renderDashboard(store.listTenants(), guard.stats, summary));
  });

  app.get("/healthz", async () => ({ ok: true, llm: llm.name, paused: guard.paused }));

  // 6) ConversationRelay WebSocket.
  app.register(async (scope) => {
    scope.get(
      "/ws",
      {
        websocket: true,
        preValidation: async (req, reply) => {
          const sig = req.headers["x-twilio-signature"];
          if (!guard.verifyWebSocket(typeof sig === "string" ? sig : undefined, req.url)) {
            req.log.warn("rejected WebSocket upgrade with invalid Twilio signature");
            return reply.code(403).send("invalid signature");
          }
        },
      },
      (socket, req) => {
        const session = new RelaySession({
          config,
          llm,
          store,
          memory,
          metrics,
          guard,
          send: (m) => {
            if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m));
          },
          close: () => socket.close(1008, "unauthorized"),
          log: (msg, extra) => req.log.info(extra ?? {}, msg),
        });
        socket.on("message", (data) => {
          session.handle(data.toString()).catch((err) => req.log.error({ err }, "session handler failed"));
        });
        socket.on("close", () => session.onClose());
        socket.on("error", (err) => req.log.error({ err }, "websocket error"));
      },
    );
  });

  return { app, config, store, memory, guard, metrics, llm };
}

async function main() {
  await import("dotenv/config");
  const config = loadConfig();
  const ctx = await buildServer(config);
  if (!config.verifyTwilioSignature) ctx.app.log.warn("Twilio signature validation is OFF (no TWILIO_AUTH_TOKEN). Fine for local testing only.");
  await ctx.app.listen({ port: config.port, host: config.host });
  ctx.app.log.info(`Crewline listening on :${config.port} — webhook ${config.publicBaseUrl}/twiml, relay ${websocketUrl(config)}, board ${config.publicBaseUrl}/dashboard, LLM ${ctx.llm.name}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
