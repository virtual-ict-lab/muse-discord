// Fake Slack: Web API + file host + Socket Mode on localhost.
import type { ServerWebSocket } from "bun";
import { BOT_SCOPES } from "../src/slack/setup.ts";
import { tsAfter, tsFromMs } from "../src/slack/text.ts";
import type { SChannel, SFile, SMessage, SUser } from "../src/slack/client.ts";

export const BOT_TOKEN = "xoxb-good-bot-secret";
export const APP_ID = "A0APP1";
export const APP_TOKEN = `xapp-1-${APP_ID}-good-app-secret`;
export const CONFIG_TOKEN = "xoxe.xoxp-good-config-secret";
export const CLIENT_SECRET = "client-secret-value";
export const TEAM = "T0TEAM";
export const BOT = { user_id: "U0BOT", bot_id: "B0BOT" };
export const ALICE = "U0ALICE";
export const BOB = "U0BOB";
export const GENERAL = "C0GENERAL";
export const RANDOM = "C0RANDOM";
export const OTHER = "C0OTHER"; // public, bot not in it

const PAGE_MAX = 200;

export class FakeSlack {
  server: ReturnType<typeof Bun.serve<{}>>;
  /** A second origin: redirects to it must not carry the token */
  foreign: ReturnType<typeof Bun.serve>;
  foreignAuth: (string | null)[] = [];
  calls: { method: string; args: Record<string, any>; auth: string | null }[] = [];
  channels: (SChannel & { is_member: boolean })[] = [];
  messages = new Map<string, SMessage[]>();
  users: SUser[] = [];
  files = new Map<string, SFile & { data?: Uint8Array }>();
  fileRequests: { path: string; auth: string | null }[] = [];
  scopes = [...BOT_SCOPES];
  botAppId = APP_ID;
  rateLimitNext = 0;
  /** Page size forced on history, to exercise pagination */
  historyPage = PAGE_MAX;
  generateAppToken = true;
  /** method -> error to return instead */
  failures = new Map<string, string>();
  sockets: ServerWebSocket<{}>[] = [];
  acks: string[] = [];
  answerPings = true;
  private seq = 0;

  constructor() {
    const old = Math.floor(Date.now() / 1000) - 90 * 86400;
    const pub = (id: string, name: string, is_member: boolean) => ({ id, name, is_channel: true, is_private: false, created: old, is_member });
    this.channels = [pub(GENERAL, "general", true), pub(RANDOM, "random", true), pub(OTHER, "other", false)];
    for (const c of this.channels) this.messages.set(c.id, []);
    this.users = [
      { id: ALICE, name: "alice", profile: { display_name: "Alice", real_name: "Alice Smith" } },
      { id: BOB, name: "bob", profile: { display_name: "", real_name: "Bob Jones" } },
      { id: "U0BOB2", name: "bobby", profile: { display_name: "Bobby", real_name: "Bobby Tables" } },
      { id: "U0GONE", name: "alice-old", deleted: true, profile: { display_name: "Alice" } },
      { id: BOT.user_id, name: "muse", is_bot: true, profile: { display_name: "muse" } },
    ];
    this.foreign = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) => {
        this.foreignAuth.push(req.headers.get("authorization"));
        return new Response("foreign-bytes", { headers: { "content-type": "text/plain" } });
      },
    });
    this.server = Bun.serve<{}>({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req, server) => {
        if (new URL(req.url).pathname === "/socket") return server.upgrade(req, { data: {} }) ? undefined : new Response("no", { status: 400 });
        return this.handle(req);
      },
      websocket: {
        open: (ws) => {
          this.sockets.push(ws);
          ws.send(JSON.stringify({ type: "hello", connection_info: { app_id: APP_ID }, num_connections: 1 }));
        },
        message: (_, raw) => {
          this.acks.push(JSON.parse(String(raw)).envelope_id);
        },
      },
    });
  }

  get origin() {
    return `http://127.0.0.1:${this.server.port}`;
  }
  get env() {
    return { SLACK_API_BASE: `${this.origin}/api`, SLACK_FILES_ORIGIN: this.origin, TWEMOJI_BASE: `${this.origin}/twemoji` };
  }
  stop() {
    this.server.stop(true);
    this.foreign.stop(true);
  }
  called(method: string) {
    return this.calls.filter((c) => c.method === method);
  }

  nextTs(ms = Date.now()) {
    this.seq++;
    const [s] = tsFromMs(ms).split(".");
    return `${s}.${String(this.seq).padStart(6, "0")}`;
  }
  post(channel: string, user: string, text: string, extra: Partial<SMessage> = {}): SMessage {
    const m: SMessage = { type: "message", ts: this.nextTs(), user, text, ...extra };
    this.messages.get(channel)!.push(m);
    if (m.thread_ts && m.thread_ts !== m.ts) {
      const parent = this.messages.get(channel)!.find((x) => x.ts === m.thread_ts)!;
      parent.thread_ts = parent.ts;
      parent.reply_count = (parent.reply_count ?? 0) + 1;
      parent.latest_reply = m.ts;
    }
    return m;
  }
  addChannel(c: Partial<SChannel> & { id: string }, is_member = true) {
    this.channels.push({ created: Math.floor(Date.now() / 1000), ...c, is_member });
    this.messages.set(c.id, []);
  }

  // ---- Socket Mode ----
  send(payload: unknown) {
    this.sockets.at(-1)!.send(JSON.stringify(payload));
  }
  event(event: Record<string, unknown>, envelope_id: string) {
    this.send({ type: "events_api", envelope_id, accepts_response_payload: false, payload: { team_id: TEAM, event } });
  }

  // ---- HTTP ----
  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const auth = req.headers.get("authorization");
    if (url.pathname.startsWith("/upload/")) {
      const f = this.files.get(url.pathname.slice(8))!;
      f.data = new Uint8Array(await req.arrayBuffer());
      this.calls.push({ method: "(upload)", args: { id: f.id, size: f.data.length }, auth });
      return new Response("OK");
    }
    if (url.pathname.startsWith("/files/") || url.pathname.startsWith("/public/") || url.pathname.startsWith("/twemoji/")) {
      this.fileRequests.push({ path: url.pathname, auth });
      if (url.pathname === "/files/redirect") return Response.redirect(`http://127.0.0.1:${this.foreign.port}/x`, 302);
      if (url.pathname.startsWith("/files/") && auth !== `Bearer ${BOT_TOKEN}`) return new Response("<html>sign in</html>", { headers: { "content-type": "text/html" } });
      return new Response("image-bytes", { headers: { "content-type": "image/png" } });
    }
    if (!url.pathname.startsWith("/api/")) return new Response("not found", { status: 404 });
    const method = url.pathname.slice(5);
    const args: Record<string, any> = {};
    for (const [k, v] of new URLSearchParams(await req.text())) args[k] = /^[[{]/.test(v) ? JSON.parse(v) : v;
    this.calls.push({ method, args, auth });
    if (this.rateLimitNext > 0) {
      this.rateLimitNext--;
      return Response.json({ ok: false, error: "ratelimited" }, { status: 429, headers: { "retry-after": "1" } });
    }
    const body = this.failures.has(method) ? { error: this.failures.get(method) } : this.api(method, args, auth?.replace("Bearer ", "") ?? "");
    const ok = !("error" in body);
    return Response.json({ ok, ...body }, { headers: auth === `Bearer ${BOT_TOKEN}` ? { "x-oauth-scopes": this.scopes.join(",") } : {} });
  }

  private page<T>(items: T[], a: Record<string, any>, max = PAGE_MAX): { slice: T[]; response_metadata: { next_cursor: string }; has_more: boolean } {
    const start = Number(a.cursor ?? 0);
    const end = start + Math.min(Number(a.limit ?? 100), max);
    const more = end < items.length;
    return { slice: items.slice(start, end), has_more: more, response_metadata: { next_cursor: more ? String(end) : "" } };
  }
  private inRange(m: SMessage, a: Record<string, any>) {
    const inc = a.inclusive === "true";
    if (a.oldest && !tsAfter(m.ts, a.oldest) && !(inc && m.ts === a.oldest)) return false;
    if (a.latest && !tsAfter(a.latest, m.ts) && !(inc && m.ts === a.latest)) return false;
    return true;
  }

  private api(method: string, a: Record<string, any>, token: string): Record<string, unknown> {
    const want = method === "apps.connections.open" ? APP_TOKEN : method.startsWith("apps.manifest.") ? CONFIG_TOKEN : BOT_TOKEN;
    if (token !== want) return { error: "invalid_auth" };
    const ch = this.channels.find((c) => c.id === a.channel || c.id === a.channel_id);
    const msgs = ch ? this.messages.get(ch.id)! : [];
    const msg = msgs.find((m) => m.ts === (a.ts ?? a.timestamp));
    if ((a.channel || a.channel_id) && !ch) return { error: "channel_not_found" };
    const needsMember = /^(conversations\.(history|replies)|chat\.postMessage|files\.completeUploadExternal)$/.test(method);
    if (needsMember && !ch!.is_member) return { error: "not_in_channel" };
    if ((method === "conversations.history" || method === "conversations.replies") && a.oldest !== undefined && !(Number(a.oldest) > 0)) {
      return { error: "invalid_ts_oldest" };
    }

    switch (method) {
      case "auth.test":
        return { team_id: TEAM, team: "Test Team", user: "muse", ...BOT };
      case "bots.info":
        return { bot: { id: a.bot, app_id: this.botAppId } };
      case "apps.connections.open":
        return { url: `ws://127.0.0.1:${this.server.port}/socket?ticket=one-time-ticket` };
      case "apps.manifest.validate":
        return {};
      case "apps.manifest.create":
        return {
          app_id: APP_ID,
          credentials: { client_id: "1.2", client_secret: CLIENT_SECRET, signing_secret: CLIENT_SECRET },
          ...(a.generate_app_token === "true" && this.generateAppToken ? { app_token: APP_TOKEN } : {}),
        };
      case "conversations.info":
        return { channel: ch };
      case "users.conversations":
      case "conversations.list": {
        const p = this.page(this.channels.filter((c) => method === "conversations.list" || c.is_member), a);
        return { ...p, channels: p.slice, slice: undefined };
      }
      case "conversations.join":
        ch!.is_member = true;
        return { channel: ch };
      case "conversations.open": {
        const id = `D0${a.users.slice(2)}`;
        if (!this.channels.some((c) => c.id === id)) this.addChannel({ id, is_im: true, user: a.users });
        return { channel: { id } };
      }
      case "conversations.history": {
        // Newest first; replies are absent unless broadcast
        const list = msgs.filter((m) => (!m.thread_ts || m.thread_ts === m.ts || m.subtype === "thread_broadcast") && this.inRange(m, a));
        const p = this.page(list.toReversed(), a, this.historyPage);
        return { ...p, messages: p.slice, slice: undefined };
      }
      case "conversations.replies": {
        if (!msg) return { error: "thread_not_found" };
        // A reply's own ts returns just that message
        if (msg.thread_ts && msg.thread_ts !== msg.ts) return { messages: [msg] };
        const list = msgs.filter((m) => m.ts === msg.ts || (m.thread_ts === msg.ts && this.inRange(m, a)));
        const p = this.page(list, a);
        return { ...p, messages: p.slice, slice: undefined };
      }
      case "chat.postMessage": {
        const m = this.post(ch!.id, BOT.user_id, a.text ?? "", { bot_id: BOT.bot_id, ...(a.thread_ts ? { thread_ts: a.thread_ts } : {}) });
        return { channel: ch!.id, ts: m.ts, message: m };
      }
      case "chat.update":
        if (!msg) return { error: "message_not_found" };
        if (msg.user !== BOT.user_id) return { error: "cant_update_message" };
        msg.text = a.text;
        return { channel: ch!.id, ts: msg.ts };
      case "chat.delete":
        if (!msg) return { error: "message_not_found" };
        this.messages.set(ch!.id, msgs.filter((m) => m !== msg));
        return { ts: a.ts };
      case "reactions.add":
        if (!msg) return { error: "message_not_found" };
        msg.reactions ??= [];
        if (msg.reactions.some((r) => r.name === a.name)) return { error: "already_reacted" };
        msg.reactions.push({ name: a.name, count: 1, users: [BOT.user_id] });
        return {};
      case "reactions.remove":
        if (!msg?.reactions?.some((r) => r.name === a.name)) return { error: "no_reaction" };
        msg.reactions = msg.reactions.filter((r) => r.name !== a.name);
        return {};
      case "pins.add":
      case "pins.remove":
        return msg ? {} : { error: "message_not_found" };
      case "users.info": {
        const user = this.users.find((u) => u.id === a.user);
        return user ? { user } : { error: "user_not_found" };
      }
      case "users.list": {
        const p = this.page(this.users, a, 2);
        return { ...p, members: p.slice, slice: undefined };
      }
      case "emoji.list":
        return { emoji: { party: `${this.origin}/public/party.png`, fiesta: "alias:party" } };
      case "files.getUploadURLExternal": {
        const id = `F0UP${this.files.size + 1}`;
        this.files.set(id, { id, name: a.filename, size: Number(a.length) });
        return { upload_url: `${this.origin}/upload/${id}`, file_id: id };
      }
      case "files.completeUploadExternal": {
        const files = a.files.map((f: { id: string }) => this.files.get(f.id)!);
        if (files.some((f: { data?: Uint8Array; size: number }) => f.data?.length !== f.size)) return { error: "file_upload_size_mismatch" };
        const m = this.post(ch!.id, BOT.user_id, a.initial_comment ?? "", { bot_id: BOT.bot_id, subtype: "file_share", files, ...(a.thread_ts ? { thread_ts: a.thread_ts } : {}) });
        for (const f of files) f.shares = { public: { [ch!.id]: [{ ts: m.ts }] } };
        return { files: files.map((f: SFile) => ({ id: f.id, title: f.name })) };
      }
      case "files.info": {
        const f = this.files.get(a.file);
        return f ? { file: { ...f, data: undefined } } : { error: "file_not_found" };
      }
    }
    return { error: "unknown_method" };
  }
}
