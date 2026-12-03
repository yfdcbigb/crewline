# Crewline — the hands-free job line for field crews

**Crewline: field techs call; it reschedules their afternoon hands-free.**

A plumber is under a sink at 11:15 with a dead shutoff valve. Instead of texting dispatch with wet hands, they call Crewline:

> **Crewline:** Hi Alex, it's Crewline. You're on the Patel job, one of five done today. What do you need?
> **Tech:** I need a three-quarter inch ball valve, and I'm gonna be late.
> **Crewline:** One sec. None on the van. Eastside depot has four. I've held one three-quarter inch brass ball valve for you at Eastside until 2 PM. Eastside is at 1200 Industrial—
> **Tech:** *(talking over it)* yeah yeah I know where it is
> **Crewline:** Got it. How late are you running?
> **Tech:** Like an hour and a half.
> **Crewline:** One sec. That pushes Greenway Dental to 1:50 PM and Okafor to 3:40 PM, both still inside their windows. Rossi would run past 6 PM, so I'd move Rossi to tomorrow at 8 AM. Want me to do that?
> **Tech:** Yes — actually no, put Rossi on the day after instead.
> **Crewline:** One sec. Done. Greenway Dental 1:50 PM, Okafor 3:40 PM, and Rossi Saturday at 8 AM. All three customers get a text.

This is the output of `npm run sim -- interrupt` and `npm run sim -- callback`, which use the offline rule-based brain and make no API calls. The weekday depends on the date you run it. With Claude connected the wording changes, but the tools, data and numbers stay the same.

Built for the Twilio Voice AI Hackathon, Track 1 (The Voice AI Agent), on **Twilio ConversationRelay** + **Claude**.

## What's different from a support bot

| A standard phone bot | Crewline |
|---|---|
| The caller is a customer asking questions | The caller is the worker; Crewline does a chain of real writes for them (hold a part, shift three appointments, queue three customer texts), every one undoable |
| Transfers drop you into a queue and you start over | Before the call connects, the dispatcher's phone plays a whisper (exact text asserted in `test/field-tools.test.ts`): *"Crewline transfer, ticket H-1. Alex Rivera at the Patel job, 220 Oak Avenue. Urgent. Slab leak at Patel, needs a supervisor. Changes today: one three-quarter inch brass ball valve held at Eastside depot; day pushed back 90 minutes, three appointments moved."* |
| Every call starts from zero | Call back and the greeting picks up where you left off (`npm run sim -- callback`): *"Welcome back, Alex. Your three-quarter inch ball valve is held at Eastside until 2 PM, and Rossi is now Saturday at 8 AM. What's next?"* |

## Architecture

```mermaid
flowchart LR
  Phone["Technician's phone"] -->|PSTN call| TW["Twilio number"]
  TW -->|"POST /twiml (signed)"| S
  TW <-->|"ConversationRelay<br/>STT · TTS · barge-in<br/>WebSocket /ws (signed + one-time token)"| S
  subgraph S["Crewline server (Node.js, Fastify)"]
    RS["relay-session.ts<br/>streaming turns · interrupt truncation<br/>DTMF 0 · time limits · handoff"]
    LLM["llm.ts → Claude (streaming, tool use)<br/>llm-offline.ts → local rule brain"]
    T["field-tools.ts<br/>9 tools + spoken failure lines"]
    JS["job-store.ts<br/>per-caller sandbox · day-shift math · undo"]
    M["caller-memory.ts"]
    G["call-guard.ts<br/>signatures · caps · pause switch"]
    RS --> LLM
    RS --> T --> JS
    RS --> M
  end
  S -->|"end + handoffData"| TW
  TW -->|"POST /connect-action"| S
  S -->|"&lt;Dial&gt; + whisper (crew only)"| D["Dispatcher phone"]
  S --> B["/dashboard<br/>live dispatch board"]
  U["Twilio Usage Triggers"] -->|"POST /usage-alert"| G
```

How a turn works:

1. Twilio transcribes the caller and sends a `prompt` message over the WebSocket.
2. `relay-session.ts` streams Claude's reply token by token back as `text` messages, so Twilio starts speaking before the sentence is finished.
3. If Claude calls tools, the session says "One sec.", runs the tools against the caller's sandbox, feeds the results back to Claude and keeps streaming. A turn can use up to 4 tool rounds.
4. If the caller talks over the agent, Twilio sends `interrupt`. The session aborts the model stream and cuts the stored reply down to `utteranceUntilInterrupt`, so the model knows what the caller actually heard.
5. `transfer_to_dispatcher` (or pressing **0**) sends `end` with `handoffData`. Twilio then calls `/connect-action`, which returns `<Dial>` with a whisper for crew numbers, or a dispatch-board ticket for everyone else.

The greeting is built from memory and sent as `welcomeGreeting` in the TwiML, so it plays without waiting on the model.

## The 9 tools

| Tool | What it does | When it fails, the caller hears |
|---|---|---|
| `get_my_day` | Today's jobs, times, windows, status | "I can't pull up your schedule right now. Want me to get dispatch?" |
| `find_job` | Fuzzy lookup: "the dental place by the harbor" → Greenway Dental, door code | "I don't see a job matching '…' today. Which customer or street is it?" / "Did you mean Chen or Okafor?" |
| `update_job_status` | en route / on site / completed / needs parts / cannot complete | "I couldn't update Chen — that status change isn't allowed from completed." |
| `check_parts` | Van + depot stock | "I can't find a part called '…'. Can you give me the size or the part number?" |
| `reserve_part` | Hold a part at a depot | "Westgate depot only has 1 of those. Want me to hold 1, or check the other depot?" |
| `shift_my_day` | Running late: recompute the day, keep jobs that still fit the customer's window, move the rest to the customer's next slot (preview, then commit after a yes) | "I can't work out a new plan for a delay of … minutes. Tell me which job you want to move and I'll do it one by one." |
| `reschedule_job` | Move one job (checks customer availability) | "Rossi isn't available then. I can do tomorrow at 8 AM or Saturday at 8 AM." |
| `undo_change` | Reverse a change from this call (stock, texts and times restored) | "There's nothing left to undo from this call." |
| `transfer_to_dispatcher` | Ticket + `end` with 6 context fields | Dispatcher doesn't answer: "Dispatch didn't pick up. I've posted ticket H-1 with everything we covered, and they'll call you back." |

Every failure line lives in `FAILURE_LINES` in `src/field-tools.ts`, and `test/field-tools.test.ts` asserts each one word for word.

## Run it locally (no Twilio account needed)

Requirements: Node.js 20+.

```bash
npm install
npm test                 # 76 tests: tools, interruptions, guard, WebSocket end-to-end
npm run sim -- all       # plays Twilio's side of 5 scripted calls over the real WebSocket
npm run metrics -- --file logs/sim-metrics.jsonl
```

`npm run sim` starts an in-process server with the **offline rule-based brain** (`src/llm-offline.ts`). It speaks the same streaming/tool protocol as Claude, so the whole call path runs without any paid API. Scenarios: `late-day`, `late-day-manual`, `interrupt`, `callback`, `handoff`.

To try the dashboard, run `npm start`, run `npm run sim -- all --url http://localhost:8080` in another terminal, then open http://localhost:8080/dashboard.

## Run it on a real phone number

You need a Twilio account upgraded from trial (trial accounts do not include ConversationRelay), a Twilio phone number, and an Anthropic API key.

1. `cp .env.example .env` and fill in `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `ANTHROPIC_API_KEY`. Optionally add `DISPATCHER_NUMBER` and `CREW_NUMBERS` (your own phones) to try the real transfer.
2. Start a tunnel: `ngrok http 8080`. Put the https URL in `PUBLIC_BASE_URL`.
3. `npm start`. The log prints the webhook URL and which model is in use.
4. In the Twilio Console → Phone Numbers → your number → Voice: **A call comes in** → Webhook → `https://<your-ngrok>/twiml` (HTTP POST).
5. Call the number. Open `https://<your-ngrok>/dashboard` to watch jobs move.
6. Protect the number before sharing it:
   - `npm run setup:usage-triggers` prints the plan; add `-- --yes` to create the triggers.
   - In the Console, open Voice → Settings → Geo permissions and allow only your dispatcher's country.
   - In the Anthropic console, set a monthly spend limit.

For judging, run it on an always-on host (any small VM or container host with a persistent disk for `data/runtime/`) with `NODE_ENV=production`. Production mode refuses to start without signature validation, an https URL and a hash salt.

## Abuse and cost protection

| Threat | Protection |
|---|---|
| Fake webhooks / WebSocket connections | `X-Twilio-Signature` checked on every webhook and on the WebSocket upgrade. Each call also gets a one-time `sessionToken` (`<Parameter>`, 2-minute TTL, bound to the CallSid). |
| Call flooding | 5 calls per number per day, 10 per day shared by withheld numbers, and 150 per day for the whole line. Calls over a cap get one `<Say>` and a hangup, with no AI cost. |
| Long calls | Warning at 220 s, `end` at 240 s; 30 model turns per call, 300 output tokens per reply |
| Toll fraud via transfer | The model cannot choose a number: transfers only ring `DISPATCHER_NUMBER`, and only for `CREW_NUMBERS`. Demo callers get a board ticket, never an outbound call. `<Dial timeLimit="300">`. |
| Runaway spend | Usage triggers ($5/day, 150 calls/day, $40/month) call `/usage-alert`, which pauses the line. A daily pause lifts at midnight; a monthly pause stays until you clear `paused` in `data/runtime/guard.json`. |
| Judges stepping on each other | Every caller gets their own sandbox copy of the demo day, keyed by a salted hash of their number and reset daily. Numbers appear only masked (`***1234`). Transcripts are not logged by default. |

## Call metrics

Every turn, interrupt, tool call and call is logged to `logs/metrics.jsonl` (see `src/call-metrics.ts`). `npm run metrics` reports:

- **First token**: time from receiving the caller's final transcript to sending the first `text` token.
- **Interrupt → model stopped**: time from receiving `interrupt` to the aborted model stream finishing. Twilio's `durationUntilInterruptMs` is logged next to it.
- **Tool calls**: ok / failed with a spoken fallback / exceptions.

Local numbers from `npm run sim -- all` (offline brain, so no model network time): see `docs/REPORT.md`. Real-call numbers will be added after the first live calls. Caller-perceived latency also includes Twilio speech recognition and TTS, so it is measured on call recordings.

## Repository layout

```
src/server.ts          Fastify app: /twiml /connect-action /whisper /dial-result /usage-alert /dashboard /healthz /ws
src/relay-session.ts   One call: ConversationRelay messages, streaming turn loop, interrupts, DTMF, limits, handoff
src/llm.ts             Model interface + Claude streaming adapter (prompt caching on tools + static prompt)
src/llm-offline.ts     Deterministic local brain for tests and the simulator
src/agent-prompt.ts    System prompt, per-call context, memory-based greeting
src/field-tools.ts     9 tool schemas, input validation, implementations, spoken failure lines
src/job-store.ts       Per-caller sandbox, day-shift planning, change log and undo
src/caller-memory.ts   Cross-call memory built from the change log (never model-generated)
src/call-guard.ts      Signatures, session tokens, daily caps, pause switch
src/call-metrics.ts    Metrics JSONL + summary
src/dashboard.ts       Live dispatch board
src/twiml.ts           TwiML builders
src/config.ts          Environment parsing and production safety checks
data/seed/             Demo technician day, customers, depots, parts
scripts/               simulate-call.ts, metrics-report.ts, setup-usage-triggers.ts
test/                  vitest suites
docs/                  design notes and plan (Chinese), REPORT.md
```

## License

MIT, see [LICENSE](LICENSE). The demo company, customers and addresses are fictional.
