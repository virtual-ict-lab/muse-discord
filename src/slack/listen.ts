// `slack listen`: receive events over Socket Mode and append triggers to a JSONL spool.
// Never touches the SQLite watermarks. Operational logs go to stdout as JSON Lines.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ToolError } from "../discord.ts";
import { resolveInsideCwd } from "../paths.ts";
import { SlackClient, SlackError, type SMessage } from "./client.ts";
import { loadCredentials } from "./config.ts";
import { tsToIso } from "./text.ts";
import { CONTENT_SUBTYPES, userName, type SlackIdentity } from "./tools.ts";

const MAX_CONTENT_CHARS = 500;
const DEDUPE_SIZE = 1000;
const MAX_BACKOFF_SEC = 60;
/** Slack resends an event not acknowledged within 3 s, so name lookups must not hold it up. */
const NAME_TIMEOUT_MS = 1000;
const PING_MS = Number(process.env.SLACK_PING_INTERVAL_MS) || 30_000; // env is for tests
/** Reconnecting won't help */
const FATAL_ERRORS = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "not_allowed_token_type", "missing_scope", "forbidden_team", "socket_mode_not_enabled"]);

export type SlackTrigger = "mention" | "watched_channel" | "dm";

export interface SlackEvent extends SMessage {
  type: string;
  channel: string;
  channel_type?: string;
}

/** Decide whether an event is a trigger. Returns null if it should be ignored. */
export function slackTrigger(e: SlackEvent, bot: SlackIdentity, watched: Set<string>): SlackTrigger | null {
  if ((e.type !== "message" && e.type !== "app_mention") || !e.ts || !e.channel) return null;
  if (!CONTENT_SUBTYPES.has(e.subtype)) return null; // edits, deletions, joins…
  if (e.user === bot.user_id || (e.bot_id && e.bot_id === bot.bot_id)) return null; // only our own messages; other bots are kept
  if (e.type === "app_mention" || new RegExp(`<@${bot.user_id}(\\|[^>]*)?>`).test(e.text ?? "")) return "mention";
  if (e.channel_type === "im") return "dm";
  return watched.has(e.channel) ? "watched_channel" : null;
}

export async function runSlackListen(): Promise<never> {
  let secrets: string[] = [];
  const redact = (s: string) => secrets.reduce((acc, t) => acc.split(t).join("[REDACTED]"), s);
  const log = (event: string, fields: Record<string, unknown> = {}) =>
    void process.stdout.write(redact(JSON.stringify({ ts: new Date().toISOString(), event, ...fields })) + "\n");
  const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const die = (fields: Record<string, unknown>): never => {
    log("error", fields);
    process.exit(1);
  };

  let creds: ReturnType<typeof loadCredentials>;
  try {
    creds = loadCredentials();
  } catch (e) {
    return die({ message: errMsg(e) });
  }
  if (!creds.botToken || !creds.appToken) {
    return die({ code: "MISSING_TOKEN", message: `listen needs the bot token (xoxb-) and the app-level token (xapp-); register them with \`slack auth\`` });
  }
  secrets = [creds.botToken, creds.appToken];

  const spoolPath = resolveInsideCwd(process.env.SLACK_WAKE_SPOOL_PATH?.trim() || "./data/slack-wake-events.jsonl", "SLACK_WAKE_SPOOL_PATH");
  const statePath = resolveInsideCwd(process.env.SLACK_LISTEN_STATE_PATH?.trim() || "./data/slack-listen-state.json", "SLACK_LISTEN_STATE_PATH");
  mkdirSync(dirname(spoolPath), { recursive: true });
  mkdirSync(dirname(statePath), { recursive: true });
  const watched = new Set((process.env.SLACK_WAKE_CHANNEL_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean));

  const slack = new SlackClient(creds.botToken);
  const app = new SlackClient(creds.appToken);

  // ---- dedupe ring (a mention arrives as both app_mention and message; unacked events are resent) ----
  let seen = new Set<string>();
  if (existsSync(statePath)) {
    try {
      seen = new Set(JSON.parse(readFileSync(statePath, "utf8")).recent_messages);
    } catch (e) {
      log("error", { message: `ignoring unreadable state file: ${errMsg(e)}` });
    }
  }
  const remember = (key: string) => {
    seen.add(key);
    while (seen.size > DEDUPE_SIZE) seen.delete(seen.values().next().value!);
    const tmp = `${statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify({ recent_messages: [...seen] }));
    renameSync(tmp, statePath);
  };

  // ---- events ----
  let bot: SlackIdentity | undefined = creds.identity;
  const userNames = new Map<string, string>();
  async function authorName(e: SlackEvent): Promise<string> {
    const fallback = e.username ?? e.bot_profile?.name ?? e.user ?? e.bot_id ?? "unknown";
    if (!e.user) return fallback;
    if (userNames.has(e.user)) return userNames.get(e.user)!;
    const lookup = slack.user(e.user).then(userName, () => null);
    const name = await Promise.race([lookup, Bun.sleep(NAME_TIMEOUT_MS).then(() => null)]);
    if (name) userNames.set(e.user, name);
    return name ?? fallback;
  }

  async function onEvent(e: SlackEvent, team: string | undefined) {
    const reason = slackTrigger(e, bot!, watched);
    const key = `${e.channel}:${e.ts}`;
    if (!reason || seen.has(key)) return;
    const line = JSON.stringify({
      reason,
      message_id: e.ts,
      channel_id: e.channel,
      team_id: team ?? bot!.team_id,
      thread_ts: e.thread_ts ?? null,
      author_id: e.user ?? e.bot_id ?? null,
      author_name: await authorName(e),
      content: redact(Array.from(e.text ?? "").slice(0, MAX_CONTENT_CHARS).join("")),
      timestamp: tsToIso(e.ts),
      detected_at: new Date().toISOString(),
    });
    appendFileSync(spoolPath, line + "\n"); // one write per line (O_APPEND)
    remember(key); // spool first: a crash in between duplicates rather than loses
    log("trigger", { reason, message_id: e.ts, channel_id: e.channel });
  }

  // ---- connection ----
  let ws: WebSocket | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoff = 1;
  let stopping = false;
  let queue: Promise<void> = Promise.resolve(); // events are handled one at a time, in order

  const release = (sock: WebSocket | null) => {
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
    ws = null;
    if (!sock) return;
    sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
    try {
      sock.close();
    } catch {}
  };
  const reconnect = (reason: string, immediate = false) => {
    release(ws);
    if (stopping || reconnectTimer) return;
    const delay = immediate ? 0 : backoff;
    if (!immediate) backoff = Math.min(backoff * 2, MAX_BACKOFF_SEC);
    log("reconnecting", { reason, in_seconds: delay });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay * 1000);
  };

  const onPayload = (sock: WebSocket, p: any) => {
    if (p.type === "hello") {
      backoff = 1;
      log("ready", { username: bot!.username ?? null, id: bot!.user_id, app_id: p.connection_info?.app_id ?? null });
      return;
    }
    if (p.type === "disconnect") {
      if (p.reason === "link_disabled") {
        stopping = true;
        die({ message: "Socket Mode is turned off in the app settings", reason: p.reason });
      }
      if (p.reason !== "warning") reconnect(p.reason ?? "disconnect", true); // a warning is followed by the real one
      return;
    }
    if (!p.envelope_id) return;
    queue = queue.then(async () => {
      try {
        if (p.type === "events_api" && p.payload?.event) await onEvent(p.payload.event, p.payload.team_id);
      } catch (e) {
        log("error", { message: `failed to handle event, leaving it for Slack to resend: ${errMsg(e)}` });
        return;
      }
      // Acknowledge only once it is on disk
      if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ envelope_id: p.envelope_id }));
    });
  };

  async function connect() {
    let url: string;
    try {
      bot ??= await slack.authTest().then((a) => ({ team_id: a.team_id, user_id: a.user_id, bot_id: a.bot_id, username: a.user }));
      url = await app.openConnection();
    } catch (e) {
      if (e instanceof SlackError && FATAL_ERRORS.has(e.slackError ?? "")) die({ code: e.code, message: e.message });
      log("error", { code: e instanceof ToolError ? e.code : undefined, message: errMsg(e) });
      return reconnect("open_failed");
    }
    if (stopping) return;
    log("connecting", { host: new URL(url).host }); // the query string holds a one-time ticket
    const sock = new WebSocket(url);
    ws = sock;
    let alive = true;
    sock.addEventListener("pong" as any, () => (alive = true));
    sock.onopen = () => {
      pingTimer = setInterval(() => {
        if (!alive) return reconnect("ping_timeout"); // half-open connection
        alive = false;
        (sock as unknown as { ping(): void }).ping();
      }, PING_MS);
    };
    sock.onmessage = (ev) => {
      try {
        onPayload(sock, JSON.parse(String(ev.data)));
      } catch (e) {
        log("error", { message: `failed to handle payload: ${errMsg(e)}` });
      }
    };
    sock.onerror = () => log("error", { message: "websocket error" });
    sock.onclose = (ev) => {
      if (ws === sock) reconnect(`closed_${ev.code}`);
    };
  }

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    await Promise.race([queue, Bun.sleep(2000)]); // finish and ack what already arrived
    release(ws);
    log("stopped", { signal });
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("uncaughtException", (e) => log("error", { message: `uncaught: ${errMsg(e)}` }));
  process.on("unhandledRejection", (e) => log("error", { message: `unhandled: ${errMsg(e)}` }));

  await connect();
  return new Promise<never>(() => {});
}
