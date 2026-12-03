/**
 * Creates Twilio Usage Triggers that call /usage-alert, which pauses the line (design.md D6).
 *
 *   npm run setup:usage-triggers            # dry run: prints what would be created
 *   npm run setup:usage-triggers -- --yes   # creates them (needs TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, PUBLIC_BASE_URL)
 *
 * Creating triggers is free; it is still opt-in so nothing touches your account by accident.
 */
import "dotenv/config";
import twilio from "twilio";

const TRIGGERS = [
  { friendlyName: "crewline-daily-spend", usageCategory: "totalprice", triggerBy: "price", triggerValue: "5", recurring: "daily" },
  { friendlyName: "crewline-daily-calls", usageCategory: "calls", triggerBy: "count", triggerValue: "150", recurring: "daily" },
  { friendlyName: "crewline-monthly-spend", usageCategory: "totalprice", triggerBy: "price", triggerValue: "40", recurring: "monthly" },
] as const;

async function main() {
  const base = (process.env.PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
  const callbackUrl = `${base}/usage-alert`;
  console.log("Usage triggers (callback → pauses the line):");
  for (const t of TRIGGERS) console.log(`  ${t.friendlyName}: ${t.usageCategory} by ${t.triggerBy} >= ${t.triggerValue} (${t.recurring}) → ${callbackUrl}`);

  if (!process.argv.includes("--yes")) {
    console.log("\nDry run. Re-run with --yes to create them.");
    return;
  }
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) throw new Error("Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in .env");
  if (!base.startsWith("https://")) throw new Error("PUBLIC_BASE_URL must be the public https:// URL of this server");

  const client = twilio(sid, token);
  const existing = await client.usage.triggers.list({ limit: 1000 });
  for (const t of TRIGGERS) {
    if (existing.some((e) => e.friendlyName === t.friendlyName)) {
      console.log(`  skip ${t.friendlyName} (already exists)`);
      continue;
    }
    const created = await client.usage.triggers.create({ ...t, callbackUrl, callbackMethod: "POST" });
    console.log(`  created ${t.friendlyName} → ${created.sid}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
