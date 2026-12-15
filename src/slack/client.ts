// Slack Web API client. Logs go to stderr only.

import { ToolError, type ErrorCode, type UploadFile } from "../discord.ts";
import { tsValue } from "./text.ts";

// SLACK_API_BASE is for tests (points at a fake server)
const API_BASE = process.env.SLACK_API_BASE?.trim() || "https://slack.com/api";
const MAX_RATE_LIMIT_RETRIES = 2;
const PAGE = 200;

// ---- Slack objects (only the fields we use) ----
export interface SUser {
  id: string;
  name?: string;
  team_id?: string;
  deleted?: boolean;
  is_bot?: boolean;
  is_stranger?: boolean;
  real_name?: string;
  profile?: { display_name?: string; real_name?: string; avatar_hash?: string; [k: string]: unknown };
}
export interface SChannel {
  id: string;
  name?: string;
  is_im?: boolean;
  is_mpim?: boolean;
  is_private?: boolean;
  is_group?: boolean;
  is_member?: boolean;
  is_archived?: boolean;
  created?: number;
  /** IM: the other user */
  user?: string;
  topic?: { value?: string };
}
export interface SFile {
  id: string;
  name?: string | null;
  title?: string | null;
  mimetype?: string | null;
  size?: number;
  mode?: string;
  is_external?: boolean;
  original_w?: number;
  original_h?: number;
  permalink?: string;
  url_private?: string;
  url_private_download?: string;
  shares?: { public?: Record<string, { ts: string }[]>; private?: Record<string, { ts: string }[]> };
}
export interface SMessage {
  type?: string;
  subtype?: string;
  ts: string;
  user?: string;
  bot_id?: string;
  username?: string;
  bot_profile?: { name?: string };
  text?: string;
  thread_ts?: string;
  reply_count?: number;
  latest_reply?: string;
  files?: SFile[];
  attachments?: { fallback?: string; text?: string; title?: string }[];
  reactions?: { name: string; count: number; users?: string[] }[];
  edited?: { ts: string };
}
export interface SAuth {
  team_id: string;
  team?: string;
  user_id: string;
  user?: string;
  bot_id?: string;
}

interface SlackResponse {
  ok: boolean;
  error?: string;
  needed?: string;
  provided?: string;
  errors?: { message?: string; pointer?: string }[];
  response_metadata?: { next_cursor?: string; messages?: string[] };
}

export class SlackError extends ToolError {
  constructor(
    code: ErrorCode,
    message: string,
    public slackError?: string,
    status?: number,
  ) {
    super(code, message, status);
  }
  override toJSON() {
    const base = super.toJSON();
    return { error: { ...base.error, ...(this.slackError ? { slack_error: this.slackError } : {}) } };
  }
}

const UNAUTHORIZED = new Set(["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "not_allowed_token_type"]);
const FORBIDDEN = new Set([
  "missing_scope", "not_in_channel", "access_denied", "no_permission", "restricted_action", "cant_delete_message", "cant_update_message",
  "ekm_access_denied", "is_archived", "user_not_visible", "method_not_supported_for_channel_type", "cannot_dm_bot",
]);
const NOT_FOUND = new Set([
  "channel_not_found", "message_not_found", "thread_not_found", "user_not_found", "users_not_found", "file_not_found", "no_reaction",
  "no_pin", "not_pinned", "bot_not_found",
]);

function toSlackError(method: string, r: SlackResponse): SlackError {
  const err = r.error ?? "unknown_error";
  let message = `${method}: ${err}`;
  let code: ErrorCode = "SLACK_API_ERROR";
  if (UNAUTHORIZED.has(err)) code = "UNAUTHORIZED";
  else if (FORBIDDEN.has(err)) code = "FORBIDDEN";
  else if (NOT_FOUND.has(err)) code = "NOT_FOUND";
  if (err === "missing_scope") message += ` (needs ${r.needed ?? "another scope"}: add it to the app, then reinstall the app to the workspace)`;
  if (err === "not_in_channel") message += " (use join_channel for a public channel; a private one needs /invite from a member)";
  if (err === "channel_not_found") message += " (wrong id, or a private channel the bot was not invited to)";
  const details = [...(r.errors ?? []).map((e) => `${e.pointer ?? ""} ${e.message ?? ""}`.trim()), ...(r.response_metadata?.messages ?? [])];
  if (details.length) message += `: ${details.join("; ")}`;
  return new SlackError(code, message, err);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SlackClient {
  /** Scopes granted to the token, from the last response that reported them */
  scopes: string[] | null = null;

  constructor(
    private token: string | undefined,
    private missing = "Slack bot token is not registered (pipe it to `muse-discord slack auth`, or set SLACK_BOT_TOKEN)",
  ) {}

  get authorization(): string {
    return `Bearer ${this.token}`;
  }

  /** Call a method. Arguments go form-encoded (accepted by every method); objects are sent as JSON strings. */
  async call<T>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    if (!this.token) throw new ToolError("MISSING_TOKEN", this.missing);
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined) form.set(k, typeof v === "object" ? JSON.stringify(v) : String(v));
    }
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(`${API_BASE}/${method}`, {
          method: "POST",
          headers: { Authorization: this.authorization, "User-Agent": "muse-discord (slack)" },
          body: form,
        });
      } catch (e) {
        throw new ToolError("NETWORK_ERROR", `failed to reach Slack: ${(e as Error).message}`);
      }
      const data = (await res.json().catch(() => null)) as (SlackResponse & T) | null;
      if (res.status === 429 || data?.error === "ratelimited") {
        const sec = Number(res.headers.get("retry-after") ?? "1") || 1;
        if (attempt >= MAX_RATE_LIMIT_RETRIES) throw new SlackError("RATE_LIMITED", `${method}: rate limited (retry_after=${sec}s)`, "ratelimited", 429);
        console.error(`[slack] 429 on ${method}, retry in ${sec}s (${attempt + 1}/${MAX_RATE_LIMIT_RETRIES})`);
        await sleep(sec * 1000);
        continue;
      }
      if (!data) throw new SlackError("SLACK_API_ERROR", `${method}: unexpected response (HTTP ${res.status})`, undefined, res.status);
      const scopes = res.headers.get("x-oauth-scopes");
      if (scopes !== null) this.scopes = scopes.split(",").map((s) => s.trim()).filter(Boolean);
      if (!data.ok) throw toSlackError(method, data);
      return data;
    }
  }

  /** Collect every page of a cursor-paginated list. complete=false when maxPages ran out first. */
  private async pages<T>(method: string, key: string, args: Record<string, unknown>, maxPages: number): Promise<{ items: T[]; complete: boolean }> {
    const items: T[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < maxPages; i++) {
      const r = await this.call<SlackResponse & Record<string, unknown>>(method, { limit: PAGE, ...args, cursor });
      items.push(...((r[key] as T[] | undefined) ?? []));
      cursor = r.response_metadata?.next_cursor || undefined;
      if (!cursor) return { items, complete: true };
    }
    return { items, complete: false };
  }

  authTest() {
    return this.call<SAuth>("auth.test");
  }
  async channel(id: string) {
    return (await this.call<{ channel: SChannel }>("conversations.info", { channel: id })).channel;
  }
  /** Conversations the bot is a member of. */
  async myConversations() {
    const types = "public_channel,private_channel,mpim,im";
    return (await this.pages<SChannel>("users.conversations", "channels", { types, exclude_archived: true }, 50)).items;
  }
  async publicChannels() {
    return (await this.pages<SChannel>("conversations.list", "channels", { types: "public_channel", exclude_archived: true }, 50)).items;
  }
  async join(channel: string) {
    return (await this.call<{ channel: SChannel }>("conversations.join", { channel })).channel;
  }
  async openDM(user: string) {
    return (await this.call<{ channel: { id: string } }>("conversations.open", { users: user })).channel;
  }
  /** One page, newest first. */
  async history(channel: string, q: { limit?: number; oldest?: string; latest?: string; inclusive?: boolean } = {}) {
    return (await this.call<{ messages: SMessage[] }>("conversations.history", { channel, ...q })).messages;
  }
  /** Slack rejects an `oldest` of 0 (invalid_ts_oldest), so a zero watermark means "no lower bound". */
  private withOldest(args: Record<string, unknown>, oldest: string | undefined) {
    return oldest && tsValue(oldest) > 0n ? { ...args, oldest } : args;
  }
  /** Every message after `oldest` (unordered). Slack pages from the newest, so a partial result would hide the oldest ones. */
  historyAfter(channel: string, oldest: string, maxPages = 10) {
    return this.pages<SMessage>("conversations.history", "messages", this.withOldest({ channel }, oldest), maxPages);
  }
  /** Thread messages, oldest first. Slack always includes the parent. */
  replies(channel: string, ts: string, q: { oldest?: string; latest?: string } = {}, maxPages = 10) {
    const { oldest, ...rest } = q;
    return this.pages<SMessage>("conversations.replies", "messages", this.withOldest({ channel, ts, ...rest }, oldest), maxPages);
  }
  /** One message: a parent/plain message, or a reply when its thread is given. */
  async message(channel: string, ts: string, threadTs?: string): Promise<SMessage> {
    const q = { channel, latest: ts, oldest: ts, inclusive: true };
    const found = threadTs
      ? (await this.call<{ messages: SMessage[] }>("conversations.replies", { ...q, ts: threadTs })).messages
      : await this.history(channel, { latest: ts, oldest: ts, inclusive: true });
    let m = found.find((x) => x.ts === ts);
    // A reply isn't in the channel history; conversations.replies also accepts a reply's own ts
    if (!m && !threadTs) m = (await this.replies(channel, ts, {}, 1)).items.find((x) => x.ts === ts);
    if (!m) throw new SlackError("NOT_FOUND", `message ${ts} not found in ${channel}`, "message_not_found");
    return m;
  }
  postMessage(args: { channel: string; text?: string; blocks?: unknown[]; thread_ts?: string; reply_broadcast?: boolean }) {
    return this.call<{ channel: string; ts: string; message: SMessage }>("chat.postMessage", args);
  }
  updateMessage(args: { channel: string; ts: string; text?: string; blocks?: unknown[] }) {
    return this.call<{ channel: string; ts: string }>("chat.update", args);
  }
  deleteMessage(channel: string, ts: string) {
    return this.call<{ ts: string }>("chat.delete", { channel, ts });
  }
  addReaction(channel: string, timestamp: string, name: string) {
    return this.call("reactions.add", { channel, timestamp, name });
  }
  removeReaction(channel: string, timestamp: string, name: string) {
    return this.call("reactions.remove", { channel, timestamp, name });
  }
  pin(channel: string, timestamp: string) {
    return this.call("pins.add", { channel, timestamp });
  }
  unpin(channel: string, timestamp: string) {
    return this.call("pins.remove", { channel, timestamp });
  }
  async user(user: string) {
    return (await this.call<{ user: SUser }>("users.info", { user })).user;
  }
  async users() {
    return (await this.pages<SUser>("users.list", "members", {}, 100)).items;
  }
  async emojis() {
    return (await this.call<{ emoji: Record<string, string> }>("emoji.list")).emoji;
  }
  async file(file: string) {
    return (await this.call<{ file: SFile }>("files.info", { file })).file;
  }
  async botAppId(bot: string): Promise<string | undefined> {
    return (await this.call<{ bot: { app_id?: string } }>("bots.info", { bot })).bot.app_id;
  }
  async openConnection() {
    return (await this.call<{ url: string }>("apps.connections.open")).url;
  }

  /** Upload one file's bytes; it stays unshared until completeUpload. The upload URL is pre-signed, so no token is sent. */
  async uploadFile(f: UploadFile): Promise<{ id: string; title: string }> {
    const { upload_url, file_id } = await this.call<{ upload_url: string; file_id: string }>("files.getUploadURLExternal", {
      filename: f.filename,
      length: f.data.byteLength,
    });
    let res: Response;
    try {
      res = await fetch(upload_url, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: f.data });
    } catch (e) {
      throw new ToolError("NETWORK_ERROR", `upload of ${f.filename} failed: ${(e as Error).message}`);
    }
    if (!res.ok) throw new SlackError("SLACK_API_ERROR", `upload of ${f.filename} failed: HTTP ${res.status}`, undefined, res.status);
    return { id: file_id, title: f.filename };
  }
  completeUpload(args: { files: { id: string; title: string }[]; channel_id: string; thread_ts?: string; initial_comment?: string }) {
    return this.call<{ files: SFile[] }>("files.completeUploadExternal", args);
  }
}
