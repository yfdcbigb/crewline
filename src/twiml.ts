/** TwiML builders. Every attribute value and spoken string goes through xml(). */

export function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function attrs(a: Record<string, string | number | boolean | undefined>): string {
  return Object.entries(a)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => ` ${k}="${xml(String(v))}"`)
    .join("");
}

function wrap(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${body}</Response>`;
}

function say(text: string, voice: string): string {
  return `<Say${attrs({ voice })}>${xml(text)}</Say>`;
}

export interface RelayTwimlOptions {
  wsUrl: string;
  actionUrl: string;
  greeting: string;
  sessionToken: string;
  ttsProvider?: string;
  voice?: string;
  interruptSensitivity?: string;
  extraParameters?: Record<string, string>;
}

/** <Connect><ConversationRelay>: Twilio does STT/TTS/turn-taking, our WebSocket does the thinking. */
export function conversationRelayTwiml(o: RelayTwimlOptions): string {
  const params = { sessionToken: o.sessionToken, ...(o.extraParameters ?? {}) };
  const paramXml = Object.entries(params)
    .map(([name, value]) => `<Parameter${attrs({ name, value })}/>`)
    .join("");
  const relay = attrs({
    url: o.wsUrl,
    welcomeGreeting: o.greeting,
    welcomeGreetingInterruptible: "any",
    language: "en-US",
    interruptible: "any",
    interruptSensitivity: o.interruptSensitivity,
    dtmfDetection: true,
    ttsProvider: o.ttsProvider,
    voice: o.voice,
    hints: "Crewline,Patel,Greenway,Okafor,Rossi,Chen,Eastside,Westgate,ball valve,PEX,dispatch",
  });
  return wrap(`<Connect${attrs({ action: o.actionUrl })}><ConversationRelay${relay}>${paramXml}</ConversationRelay></Connect>`);
}

export function sayAndHangup(text: string, voice = ""): string {
  return wrap(`${say(text, voice)}<Hangup/>`);
}

/** Crew caller: ring the fixed dispatcher number; the dispatcher hears a context whisper first. */
export function dialDispatcherTwiml(o: { intro: string; dispatcherNumber: string; callerId: string; whisperUrl: string; dialActionUrl: string; voice?: string }): string {
  return wrap(
    `${say(o.intro, o.voice ?? "")}` +
      `<Dial${attrs({ callerId: o.callerId, timeout: 20, timeLimit: 300, action: o.dialActionUrl })}>` +
      `<Number${attrs({ url: o.whisperUrl })}>${xml(o.dispatcherNumber)}</Number>` +
      `</Dial>`,
  );
}

/** Played to the dispatcher before the calls are bridged. */
export function whisperTwiml(text: string, voice = ""): string {
  return wrap(say(text, voice));
}

export function emptyTwiml(): string {
  return wrap("");
}
