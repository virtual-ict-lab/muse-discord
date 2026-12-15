// Slack tools shared by the MCP server and the one-shot CLI.

import { extname } from "node:path";
import { z } from "zod";
import { ToolError } from "../discord.ts";
import { TWEMOJI_BASE, download, parseEmoji, safeName, splitMessage, twemojiCode } from "../media.ts";
import { resolveInsideCwd } from "../paths.ts";
import { createSpoolReader } from "../spool.ts";
import { WithImages, inlineImages, loadUploads, type ToolDef } from "../tools.ts";
import { SlackError, type SChannel, type SFile, type SlackClient, type SMessage, type SUser } from "./client.ts";
import type { SlackState } from "./state.ts";
import {
  MAX_TEXT,
  byTsAsc,
  channelId,
  defuseWords,
  maxTs,
  mentionedUsers,
  messageTs,
  reactionName,
  readableText,
  safeBlocks,
  safeChunks,
  safeText,
  tsAfter,
  tsFromMs,
  tsToIso,
  userId,
  type MentionPolicy,
  type SlackNames,
} from "./text.ts";

/** Only this host gets the bot token on downloads. SLACK_FILES_ORIGIN is for tests. */
const FILES_ORIGIN = process.env.SLACK_FILES_ORIGIN?.trim() || "https://files.slack.com";
const MAX_CHUNKS = 10;
const MAX_SECTION = 3000;
const THREAD_WINDOW_MS = 7 * 24 * 3600 * 1000;
/** Subtypes that are real messages; the rest (joins, topic changes, …) are noise for check / list_unread / listen. */
export const CONTENT_SUBTYPES = new Set([undefined, "bot_message", "file_share", "thread_broadcast", "me_message"]);

export const blockSchema = z.looseObject({ type: z.string().min(1) });
type Block = z.infer<typeof blockSchema>;

export interface SlackIdentity {
  team_id: string;
  user_id: string;
  bot_id?: string;
  username?: string;
}

export interface SendOptions {
  thread_ts?: string;
  reply_broadcast?: boolean;
  blocks?: Block[];
  files?: string[];
  mention_users?: string[];
}

export interface ScanOptions {
  channels?: string[];
  threads?: boolean;
  peek?: boolean;
  limit: number;
  includeOwn: boolean;
}

export type SlackRuntime = ReturnType<typeof createSlackRuntime>;

export const userName = (u: SUser) => u.profile?.display_name || u.profile?.real_name || u.real_name || u.name || u.id;
const channelType = (c: SChannel) => (c.is_im ? "im" : c.is_mpim ? "mpim" : c.is_private || c.is_group ? "private_channel" : "public_channel");
const isGone = (e: unknown): e is ToolError => e instanceof ToolError && (e.code === "FORBIDDEN" || e.code === "NOT_FOUND");
const skipReason = (e: ToolError) =>
  e instanceof SlackError && e.slackError === "not_in_channel" ? "not_in_channel" : e.code === "FORBIDDEN" ? "forbidden" : "not_found";

export function createSlackRuntime({ db, slack, identity }: { db: SlackState; slack: SlackClient; identity?: SlackIdentity }) {
  let cachedMe = identity;
  async function me(): Promise<SlackIdentity> {
    if (cachedMe) return cachedMe;
    const a = await slack.authTest();
    return (cachedMe = { team_id: a.team_id, user_id: a.user_id, bot_id: a.bot_id, username: a.user });
  }
  const isOwn = (m: SMessage, bot: SlackIdentity) => m.user === bot.user_id || (!!m.bot_id && m.bot_id === bot.bot_id);

  // ---- names (best effort, cached per process) ----
  const names: SlackNames = { users: new Map(), channels: new Map() };
  async function loadUsers(ids: Iterable<string>) {
    const missing = [...new Set(ids)].filter((id) => !names.users.has(id));
    for (let i = 0; i < missing.length; i += 10) {
      await Promise.all(
        missing.slice(i, i + 10).map(async (id) => {
          const name = await slack.user(id).then(userName, () => id);
          names.users.set(id, name);
        }),
      );
    }
  }
  async function loadNames(msgs: SMessage[]) {
    const texts = msgs.map(messageText);
    await loadUsers([...msgs.flatMap((m) => (m.user ? [m.user] : [])), ...mentionedUsers(...texts)]);
    const channels = new Set([...texts.join("\n").matchAll(/<#([CG][A-Z0-9]+)\|?>/g)].map((m) => m[1]!));
    for (const id of channels) {
      if (!names.channels.has(id)) names.channels.set(id, await slack.channel(id).then((c) => c.name ?? id, () => id));
    }
  }
  async function channelName(c: SChannel): Promise<string> {
    if (!c.is_im || !c.user) return c.name ?? "";
    await loadUsers([c.user]);
    return names.users.get(c.user)!;
  }

  /** Integrations often leave `text` empty and fill legacy attachments instead. */
  function messageText(m: SMessage): string {
    if (m.text) return m.text;
    return (m.attachments ?? []).map((a) => a.text || a.fallback || a.title || "").filter(Boolean).join("\n");
  }

  function formatFile(f: SFile) {
    return {
      id: f.id,
      filename: f.name ?? f.title ?? f.id,
      content_type: f.mimetype ?? null,
      ...(f.size !== undefined ? { size: f.size } : {}),
      ...(f.original_w ? { width: f.original_w, height: f.original_h } : {}),
    };
  }

  function formatMessage(m: SMessage, bot: SlackIdentity) {
    const content = messageText(m);
    const readable = readableText(content, names);
    return {
      id: m.ts,
      author: {
        id: m.user ?? m.bot_id ?? null,
        name: (m.user ? names.users.get(m.user) : undefined) ?? m.username ?? m.bot_profile?.name ?? m.bot_id ?? "unknown",
        is_bot: !!m.bot_id,
      },
      content,
      // Only present when it differs from `content`
      ...(readable !== content ? { content_readable: readable } : {}),
      timestamp: tsToIso(m.ts),
      thread_ts: m.thread_ts ?? null,
      ...(m.subtype ? { subtype: m.subtype } : {}),
      ...(m.reply_count ? { reply_count: m.reply_count } : {}),
      mentions_bot: content.includes(`<@${bot.user_id}>`) || content.includes(`<@${bot.user_id}|`),
      attachments: (m.files ?? []).map(formatFile),
      reactions: (m.reactions ?? []).map((r) => ({ emoji: r.name, count: r.count, me: (r.users ?? []).includes(bot.user_id) })),
    };
  }

  // ---- reading past watermarks ----

  /** Oldest first, up to `limit`. ackTo = last message covered (own and noise messages are passed over, not lost). */
  function pick(msgs: SMessage[], bot: SlackIdentity, o: ScanOptions, drop: (m: SMessage) => boolean = () => false) {
    const picked: SMessage[] = [];
    let ackTo: string | null = null;
    for (const m of msgs) {
      const skip = !CONTENT_SUBTYPES.has(m.subtype) || drop(m) || (!o.includeOwn && isOwn(m, bot));
      if (!skip && picked.length >= o.limit) return { picked, ackTo, truncated: true };
      if (!skip) picked.push(m);
      ackTo = m.ts;
    }
    return { picked, ackTo, truncated: false };
  }

  async function scanTargets(o: ScanOptions, skipped: object[]): Promise<SChannel[]> {
    if (!o.channels?.length) return slack.myConversations();
    const out: SChannel[] = [];
    for (const id of new Set(o.channels)) {
      try {
        const c = await slack.channel(id);
        if (c.is_member === false && !c.is_im && !c.is_mpim) skipped.push({ channel_id: id, channel_name: c.name ?? "", reason: "not_in_channel" });
        else out.push(c);
      } catch (e) {
        if (!isGone(e) || (e instanceof SlackError && e.slackError === "missing_scope")) throw e;
        skipped.push({ channel_id: id, channel_name: "", reason: skipReason(e) });
      }
    }
    return out;
  }

  /** New messages per channel (and per thread), shared by `check` and list_unread. */
  async function scan(o: ScanOptions) {
    const bot = await me();
    const team = bot.team_id;
    const skipped: object[] = [];
    const initialized: string[] = [];
    const channels: object[] = [];
    let total = 0;

    const targets = await scanTargets(o, skipped);
    // Conversations created after watching started are read from their first message
    const baselineKey = `slack_baseline:${team}`;
    const baseline = db.getMeta(baselineKey);
    const now = tsFromMs(Date.now());

    const emit = async (c: SChannel, thread: string | null, previous: string, r: ReturnType<typeof pick>) => {
      if (!o.peek && r.ackTo) db.advanceTs(team, c.id, r.ackTo, thread ?? "");
      if (r.picked.length === 0) return;
      await loadNames(r.picked);
      total += r.picked.length;
      channels.push({
        channel_id: c.id,
        channel_name: await channelName(c),
        channel_type: channelType(c),
        team_id: team,
        thread_ts: thread,
        new_count: r.picked.length,
        truncated: r.truncated,
        previous_watermark: previous,
        ack_to: r.ackTo,
        messages: r.picked.map((m) => formatMessage(m, bot)),
      });
    };

    for (const c of targets) {
      const skip = (reason: string, extra: object = {}) => skipped.push({ channel_id: c.id, channel_name: c.name ?? "", reason, ...extra });
      try {
        let watermark = db.watermark(team, c.id);
        if (watermark === null) {
          if (baseline !== null && c.created && tsAfter(`${c.created}.999999`, baseline)) {
            watermark = db.advanceTs(team, c.id, `${c.created - 1}.000000`);
          } else {
            // An empty channel has no ts to anchor on; Slack rejects oldest=0, so use the current second
            const latest = (await slack.history(c.id, { limit: 1 }))[0]?.ts ?? `${Math.floor(Date.now() / 1000)}.000000`;
            db.advanceTs(team, c.id, latest);
            db.setBaseline(team, c.id, maxTs(now, latest));
            initialized.push(c.id);
            continue;
          }
        }

        const { items, complete } = await slack.historyAfter(c.id, watermark);
        // Slack pages from the newest: with pages missing, the oldest unread ones are unknown, so nothing may be acked
        if (!complete) skip("too_many_unread");
        else await emit(c, null, watermark, pick(items.filter((m) => tsAfter(m.ts, watermark!)).sort(byTsAsc), bot, o));

        if (!o.threads) continue;
        const recent = await slack.historyAfter(c.id, tsFromMs(Date.now() - THREAD_WINDOW_MS));
        if (!recent.complete) skip("thread_scan_incomplete");
        const threads = new Map<string, string | undefined>(); // thread ts -> latest reply (undefined: unknown)
        for (const t of db.trackedThreads(team, c.id)) threads.set(t, undefined);
        for (const m of recent.items) if (m.reply_count && m.latest_reply) threads.set(m.ts, m.latest_reply);
        for (const [thread, latestReply] of [...threads].sort((a, b) => (tsAfter(a[0], b[0]) ? 1 : -1))) {
          const from = db.threadWatermark(team, c.id, thread) ?? watermark;
          if (latestReply && !tsAfter(latestReply, from)) continue;
          const r = await slack.replies(c.id, thread, { oldest: from }).catch((e) => {
            if (e instanceof SlackError && e.code === "NOT_FOUND") return null; // deleted thread
            throw e;
          });
          if (!r) continue;
          const fresh = r.items.filter((m) => m.ts !== thread && tsAfter(m.ts, from)).sort(byTsAsc);
          // A reply also sent to the channel was already reported there. Replies page oldest first, so a partial list is safe to ack
          const picked = pick(fresh, bot, o, (m) => m.subtype === "thread_broadcast");
          await emit(c, thread, from, { ...picked, truncated: picked.truncated || !r.complete });
        }
      } catch (e) {
        if (!isGone(e) || (e instanceof SlackError && e.slackError === "missing_scope")) throw e;
        skip(skipReason(e));
      }
    }
    if (baseline === null) db.setMeta(baselineKey, now);
    return { total, channels, initialized, skipped };
  }

  /** Everything in the channel up to now counts as read (including thread replies). */
  async function readToLatest(channel: string, withThreads: boolean): Promise<string> {
    const { team_id } = await me();
    const latest = (await slack.history(channel, { limit: 1 }))[0]?.ts ?? `${Math.floor(Date.now() / 1000)}.000000`;
    const now = db.advanceTs(team_id, channel, latest);
    if (withThreads) db.setBaseline(team_id, channel, maxTs(tsFromMs(Date.now()), latest));
    return now;
  }

  async function latestReply(channel: string, thread: string): Promise<string> {
    const parent = (await slack.replies(channel, thread, {}, 1)).items[0];
    return parent?.latest_reply ?? thread;
  }

  // ---- sending ----

  /** Root of the thread that a message belongs to (its own ts when it isn't in a thread). Fails if it doesn't exist. */
  async function threadRoot(channel: string, ts: string): Promise<string> {
    const m = await slack.message(channel, ts);
    return m.thread_ts ?? m.ts;
  }

  /** The upload API doesn't return the message ts; it shows up in the file's shares shortly after. */
  async function fileMessageTs(fileId: string, channel: string): Promise<string | null> {
    for (let i = 0; i < 6; i++) {
      if (i > 0) await Bun.sleep(400);
      const shares = await slack.file(fileId).then((f) => f.shares, () => undefined);
      const ts = shares?.public?.[channel]?.[0]?.ts ?? shares?.private?.[channel]?.[0]?.ts;
      if (ts) return ts;
    }
    return null;
  }

  /** Post text (split when long), blocks and files. Blocks and files follow the text. */
  async function sendMessage(channel: string, text: string | undefined, o: SendOptions = {}) {
    const uploads = await loadUploads(o.files);
    const empty = uploads.find((u) => u.data.byteLength === 0);
    if (empty) throw new ToolError("INVALID_ARGUMENT", `Slack rejects empty files: ${empty.filename}`);
    if (!text?.trim() && !uploads.length && !o.blocks?.length) throw new ToolError("INVALID_ARGUMENT", "give at least one of text, blocks, files");

    const policy: MentionPolicy = { users: o.mention_users };
    if (o.mention_users) {
      const others = mentionedUsers(text, o.blocks).filter((u) => !o.mention_users!.includes(u));
      await loadUsers(others);
      policy.names = names.users;
    }
    const chunks = text?.trim() ? safeChunks(text, policy) : [];
    if (chunks.length > MAX_CHUNKS) throw new ToolError("INVALID_ARGUMENT", `text splits into too many messages (${chunks.length})`);

    const thread = o.thread_ts ? await threadRoot(channel, o.thread_ts) : undefined;
    const common = { channel, thread_ts: thread, ...(thread && o.reply_broadcast ? { reply_broadcast: true } : {}) };
    const ids: string[] = [];
    let postedTo = channel;
    const post = async (args: { text?: string; blocks?: unknown[] }) => {
      const r = await slack.postMessage({ ...common, ...args });
      ids.push(r.ts);
      postedTo = r.channel;
    };
    let shared: { id: string; title: string }[] = [];
    try {
      const last = chunks.pop();
      for (const c of chunks) await post({ text: c });
      let comment = last;
      if (o.blocks?.length) {
        // With blocks, Slack shows `text` only in notifications, so repeat it as sections
        const sections = last ? splitMessage(last, MAX_SECTION).map((t) => ({ type: "section", text: { type: "mrkdwn", text: t } })) : [];
        await post({ text: last, blocks: safeBlocks([...sections, ...o.blocks], policy) });
        comment = undefined;
      }
      if (uploads.length) {
        for (const u of uploads) shared.push(await slack.uploadFile(u));
        await slack.completeUpload({ files: shared, channel_id: channel, thread_ts: thread, initial_comment: comment && defuseWords(comment) });
        const ts = await fileMessageTs(shared[0]!.id, channel);
        if (ts) ids.push(ts);
      } else if (comment) await post({ text: comment });
    } catch (e) {
      if (ids.length && e instanceof ToolError) e.message += ` (already sent before failing: ${ids.join(",")})`;
      throw e;
    }
    if (thread) db.trackThread((await me()).team_id, postedTo, thread);
    return {
      message_id: ids[0] ?? null,
      channel_id: postedTo,
      thread_ts: thread ?? null,
      ...(ids.length > 1 ? { message_ids: ids } : {}),
      ...(shared.length ? { attachments: shared.map((f) => ({ id: f.id, filename: f.title })) } : {}),
    };
  }

  const memberInfo = (u: SUser) => ({
    user_id: u.id,
    username: u.name ?? null,
    display_name: userName(u),
    real_name: u.profile?.real_name ?? u.real_name ?? null,
    is_bot: !!u.is_bot || u.id === "USLACKBOT",
  });
  type Member = ReturnType<typeof memberInfo>;

  /** Active workspace members whose name contains the query. */
  async function searchMembers(query: string): Promise<Member[]> {
    const q = query.replace(/^@/, "").trim().toLowerCase();
    return (await slack.users())
      .filter((u) => !u.deleted)
      .map(memberInfo)
      .filter((m) => [m.username, m.display_name, m.real_name].some((n) => n?.toLowerCase().includes(q)));
  }

  /** One human member, by id or by name. An ambiguous name fails with the candidates. */
  async function resolveMember(user: string): Promise<Member> {
    if (userId.safeParse(user).success) {
      const u = await slack.user(user);
      if (u.deleted || u.is_stranger) throw new ToolError("NOT_FOUND", `user ${user} is not an active member of this workspace`, 404);
      const m = memberInfo(u);
      if (m.is_bot) throw new ToolError("INVALID_ARGUMENT", "cannot DM a bot");
      return m;
    }
    const q = user.replace(/^@/, "").trim().toLowerCase();
    const found = (await searchMembers(q)).filter((m) => !m.is_bot);
    const exact = found.filter((m) => [m.username, m.display_name, m.real_name].some((n) => n?.toLowerCase() === q));
    const candidates = exact.length ? exact : found;
    if (candidates.length === 1) return candidates[0]!;
    if (candidates.length === 0) throw new ToolError("NOT_FOUND", `no member matches "${user}"`, 404);
    const list = candidates.slice(0, 10).map((m) => `${m.display_name} (@${m.username}, ${m.user_id})`);
    throw new ToolError("INVALID_ARGUMENT", `"${user}" matches several members; pass a user id: ${list.join("; ")}`);
  }

  async function sendDm(user: string, text: string | undefined, o: SendOptions = {}) {
    const member = await resolveMember(user);
    const dm = await slack.openDM(member.user_id);
    return { ...(await sendMessage(dm.id, text, o)), user_id: member.user_id, user_name: member.display_name };
  }

  // ---- wake spool (written by `slack listen`) ----
  const { pendingLines, writeCursor } = createSpoolReader(
    () => resolveInsideCwd(process.env.SLACK_WAKE_SPOOL_PATH?.trim() || "./data/slack-wake-events.jsonl", "SLACK_WAKE_SPOOL_PATH"),
    () => resolveInsideCwd(process.env.SLACK_WAKE_CURSOR_PATH?.trim() || "./data/slack-wake-cursor.json", "SLACK_WAKE_CURSOR_PATH"),
  );

  // ---- tool definitions ----
  const text = z.string().min(1).max(MAX_TEXT * MAX_CHUNKS).describe("Message body in Slack mrkdwn (*bold*, <https://url|label>, <@U…>). Over 4000 chars is split");
  const blocks = z.array(blockSchema).max(50).optional().describe("Block Kit blocks (CLI: a JSON object or array, flag repeatable)");
  const files = z.array(z.string().min(1)).max(10).optional().describe("Local files to upload (inside the working dir or MUSE_DISCORD_UPLOAD_DIRS)");
  const mentionUsers = z.array(userId).max(100).optional().describe("If set, only these users get pinged");
  const limit = z.number().int().min(1).max(100).optional().describe("Default 50, max 100");

  const emojiName = (s: string) => {
    const name = reactionName(s);
    if (!name) throw new ToolError("INVALID_ARGUMENT", `Slack reactions take an emoji name such as thumbsup or :thumbsup:, not "${s}"`);
    return name;
  };
  /** Treat "already in that state" as success, so a retry is harmless. */
  const idempotent = async (p: Promise<unknown>, code: string) =>
    p.then(
      () => ({ ok: true }),
      (e) => {
        if (e instanceof SlackError && e.slackError === code) return { ok: true, unchanged: true };
        throw e;
      },
    );

  const tools: Record<string, ToolDef> = {
    whoami: {
      description: "Return the bot's user id, name and workspace (token check).",
      inputSchema: {},
      handler: async () => {
        const a = await slack.authTest();
        return { id: a.user_id, username: a.user ?? null, bot_id: a.bot_id ?? null, team_id: a.team_id, team: a.team ?? null };
      },
    },

    list_channels: {
      description: "List the conversations the bot is in (channels, private channels, DMs). all=true also lists public channels it has not joined.",
      inputSchema: { all: z.boolean().optional() },
      handler: async ({ all }: { all?: boolean }) => {
        const mine = await slack.myConversations();
        const ids = new Set(mine.map((c) => c.id));
        const others = all ? (await slack.publicChannels()).filter((c) => !ids.has(c.id)) : [];
        await loadUsers(mine.flatMap((c) => (c.is_im && c.user ? [c.user] : [])));
        const row = async (c: SChannel, joined: boolean) => ({
          id: c.id,
          name: await channelName(c),
          type: channelType(c),
          topic: c.topic?.value || null,
          is_member: joined,
        });
        return { channels: await Promise.all([...mine.map((c) => row(c, true)), ...others.map((c) => row(c, false))]) };
      },
    },

    join_channel: {
      description: "Join a public channel (needed before reading or posting). Private channels can't be joined: a member has to /invite the bot.",
      inputSchema: { channel_id: channelId },
      handler: async ({ channel_id }: { channel_id: string }) => {
        const c = await slack.join(channel_id);
        return { channel_id: c.id, channel_name: c.name ?? "" };
      },
    },

    list_unread: {
      description:
        "Return messages after each watermark, oldest first, for every conversation the bot is in. Does NOT advance watermarks (use mark_read up to ack_to). " +
        "threads=true also returns thread replies, as separate entries with thread_ts. A conversation seen for the first time only records its latest message.",
      inputSchema: { per_channel_limit: limit, include_own: z.boolean().optional(), threads: z.boolean().optional() },
      handler: async (a: { per_channel_limit?: number; include_own?: boolean; threads?: boolean }) => {
        const r = await scan({ peek: true, limit: a.per_channel_limit ?? 50, includeOwn: a.include_own ?? false, threads: a.threads });
        return { channels: r.channels, initialized_channels: r.initialized, skipped_channels: r.skipped };
      },
    },

    mark_read: {
      description: "Advance the watermark of a channel, or of one thread with thread_ts. Without up_to_message_id, to the latest message. Never moves backwards.",
      inputSchema: { channel_id: channelId, up_to_message_id: messageTs.optional(), thread_ts: messageTs.optional() },
      handler: async (a: { channel_id: string; up_to_message_id?: string; thread_ts?: string }) => {
        const { team_id } = await me();
        const last =
          !a.up_to_message_id && !a.thread_ts
            ? await readToLatest(a.channel_id, false)
            : db.advanceTs(team_id, a.channel_id, a.up_to_message_id ?? (await latestReply(a.channel_id, a.thread_ts!)), a.thread_ts ?? "");
        return { channel_id: a.channel_id, thread_ts: a.thread_ts ?? null, last_read_message_id: last };
      },
    },

    get_messages: {
      description:
        "Read channel history, or one thread with thread_ts, without touching watermarks. Returns an array, oldest first: " +
        "the latest messages, or the first ones following `after`.",
      inputSchema: { channel_id: channelId, thread_ts: messageTs.optional(), limit, before: messageTs.optional(), after: messageTs.optional() },
      handler: async (a: { channel_id: string; thread_ts?: string; limit?: number; before?: string; after?: string }) => {
        if (a.before && a.after) throw new ToolError("INVALID_ARGUMENT", "before and after cannot be used together");
        const n = a.limit ?? 50;
        let msgs: SMessage[];
        if (a.thread_ts) {
          const r = await slack.replies(a.channel_id, a.thread_ts, { oldest: a.after, latest: a.before }, 50);
          msgs = r.items;
        } else if (a.after) {
          const r = await slack.historyAfter(a.channel_id, a.after, 50);
          if (!r.complete) throw new ToolError("INVALID_ARGUMENT", "too many messages after that point; pick a later one");
          msgs = r.items;
        } else msgs = await slack.history(a.channel_id, { limit: n, latest: a.before });
        msgs = msgs.filter((m) => (!a.after || tsAfter(m.ts, a.after)) && (!a.before || tsAfter(a.before, m.ts))).sort(byTsAsc);
        msgs = a.after ? msgs.slice(0, n) : msgs.slice(-n);
        await loadNames(msgs);
        const bot = await me();
        return msgs.map((m) => formatMessage(m, bot));
      },
    },

    send_message: {
      description: "Post to a channel or DM, or into a thread with thread_ts. @here / @channel / @everyone and user groups never ping.",
      inputSchema: {
        channel_id: channelId,
        content: text.optional(),
        blocks,
        files,
        thread_ts: messageTs.optional().describe("Post into this thread"),
        mention_users: mentionUsers,
      },
      handler: async (a: SendOptions & { channel_id: string; content?: string }) => sendMessage(a.channel_id, a.content, a),
    },

    reply_message: {
      description: "Reply to a message in its thread (starts the thread if there is none). reply_broadcast also shows the reply in the channel.",
      inputSchema: {
        channel_id: channelId,
        message_id: messageTs.describe("Message to reply to"),
        content: text.optional(),
        blocks,
        files,
        reply_broadcast: z.boolean().optional(),
        mention_users: mentionUsers,
      },
      handler: async (a: SendOptions & { channel_id: string; message_id: string; content?: string }) =>
        sendMessage(a.channel_id, a.content, { ...a, thread_ts: a.message_id }),
    },

    send_dm: {
      description:
        "Send a direct message to one member of the workspace, by user id or name. An ambiguous name is an error that lists the candidates. " +
        "Returns the DM channel_id (check / get_messages work on it).",
      inputSchema: { user: z.string().min(1).describe("User id or name (@ optional)"), content: text.optional(), blocks, files },
      handler: async (a: SendOptions & { user: string; content?: string }) => sendDm(a.user, a.content, a),
    },

    edit_message: {
      description: "Edit a message the bot sent. content max 4000 chars (no splitting). blocks replaces all blocks ([] removes them).",
      inputSchema: { channel_id: channelId, message_id: messageTs, content: z.string().min(1).max(MAX_TEXT).optional(), blocks },
      handler: async (a: { channel_id: string; message_id: string; content?: string; blocks?: Block[] }) => {
        if (a.content === undefined && a.blocks === undefined) throw new ToolError("INVALID_ARGUMENT", "give content and/or blocks");
        const body = a.content === undefined ? undefined : safeText(a.content);
        if (body && body.length > MAX_TEXT) throw new ToolError("INVALID_ARGUMENT", "content is over 4000 chars after escaping &, < and >");
        const r = await slack.updateMessage({ channel: a.channel_id, ts: a.message_id, text: body, blocks: a.blocks && safeBlocks(a.blocks) });
        return { message_id: r.ts, channel_id: r.channel };
      },
    },

    delete_message: {
      description: "Delete a message the bot sent.",
      inputSchema: { channel_id: channelId, message_id: messageTs },
      handler: async (a: { channel_id: string; message_id: string }) => {
        await slack.deleteMessage(a.channel_id, a.message_id);
        return { ok: true };
      },
    },

    add_reaction: {
      description: "React to a message. emoji is a name: thumbsup, :thumbsup:, or a custom emoji's name (not a Unicode character).",
      inputSchema: { channel_id: channelId, message_id: messageTs, emoji: z.string().min(1) },
      handler: async (a: { channel_id: string; message_id: string; emoji: string }) =>
        idempotent(slack.addReaction(a.channel_id, a.message_id, emojiName(a.emoji)), "already_reacted"),
    },

    remove_reaction: {
      description: "Remove the bot's own reaction (Slack doesn't let a bot remove other people's).",
      inputSchema: { channel_id: channelId, message_id: messageTs, emoji: z.string().min(1) },
      handler: async (a: { channel_id: string; message_id: string; emoji: string }) =>
        idempotent(slack.removeReaction(a.channel_id, a.message_id, emojiName(a.emoji)), "no_reaction"),
    },

    pin_message: {
      description: "Pin a message.",
      inputSchema: { channel_id: channelId, message_id: messageTs },
      handler: async (a: { channel_id: string; message_id: string }) => idempotent(slack.pin(a.channel_id, a.message_id), "already_pinned"),
    },

    unpin_message: {
      description: "Unpin a message.",
      inputSchema: { channel_id: channelId, message_id: messageTs },
      handler: async (a: { channel_id: string; message_id: string }) => idempotent(slack.unpin(a.channel_id, a.message_id), "no_pin"),
    },

    find_members: {
      description: "Search active workspace members by part of their username, display name or real name.",
      inputSchema: { query: z.string().min(1).max(100), limit: z.number().int().min(1).max(100).optional().describe("Default 10") },
      handler: async (a: { query: string; limit?: number }) => ({ members: (await searchMembers(a.query)).slice(0, a.limit ?? 10) }),
    },

    list_emojis: {
      description: "List the workspace's custom emoji. `reaction` is the name add_reaction takes; `usage` goes in message text.",
      inputSchema: {},
      handler: async () => ({
        emojis: Object.entries(await slack.emojis()).map(([name, v]) => ({
          name,
          usage: `:${name}:`,
          reaction: name,
          alias_for: v.startsWith("alias:") ? v.slice(6) : null,
        })),
      }),
    },

    fetch_attachment: {
      description:
        "Download a message's files into the local media dir and return their paths (open images with your file/image reader). " +
        "For a thread reply, also pass thread_ts. Over MCP, images are also returned inline.",
      inputSchema: {
        channel_id: channelId,
        message_id: messageTs,
        thread_ts: messageTs.optional(),
        attachment_id: z.string().regex(/^F[A-Z0-9]+$/).optional().describe("Only this file (default: all)"),
      },
      handler: async (a: { channel_id: string; message_id: string; thread_ts?: string; attachment_id?: string }) => {
        const m = await slack.message(a.channel_id, a.message_id, a.thread_ts);
        const targets = (m.files ?? []).filter((f) => !a.attachment_id || f.id === a.attachment_id);
        if (targets.length === 0) throw new ToolError("NOT_FOUND", a.attachment_id ? "attachment not found" : "message has no attachments", 404);
        const out = [];
        const skipped = [];
        for (const f of targets) {
          const url = f.url_private_download ?? f.url_private;
          // External files (Google Drive etc.) live elsewhere; deleted or over-limit ones have no URL
          if (!url || f.is_external || new URL(url).origin !== FILES_ORIGIN) {
            skipped.push({ attachment_id: f.id, reason: f.is_external ? "external_file" : "not_downloadable", permalink: f.permalink ?? null });
            continue;
          }
          const filename = f.name ?? f.title ?? f.id;
          const d = await download(url, `slack/files/${f.id}-${safeName(filename)}`, f.mimetype, { origin: FILES_ORIGIN, authorization: slack.authorization });
          out.push({ attachment_id: f.id, filename, ...d, ...(f.original_w ? { width: f.original_w, height: f.original_h } : {}) });
        }
        return new WithImages({ message_id: m.ts, files: out, ...(skipped.length ? { skipped } : {}) }, inlineImages(out));
      },
    },

    get_emoji: {
      description: "Get an emoji as an image file: a custom emoji by name (party or :party:), or a Unicode emoji (rendered with Twemoji).",
      inputSchema: { emoji: z.string().min(1) },
      handler: async ({ emoji }: { emoji: string }) => {
        const name = reactionName(emoji);
        if (!name) {
          const e = parseEmoji(emoji);
          if (e.kind !== "unicode") throw new ToolError("INVALID_ARGUMENT", `not an emoji: ${emoji}`);
          const code = twemojiCode(e.emoji);
          const d = await download(`${TWEMOJI_BASE}/${code}.png`, `emoji/unicode/${code}.png`);
          return new WithImages({ kind: "unicode", emoji: e.emoji, codepoints: code, ...d }, inlineImages([d]));
        }
        const all = await slack.emojis();
        let url = all[name];
        for (let i = 0; i < 5 && url?.startsWith("alias:"); i++) url = all[url.slice(6)];
        if (!url || url.startsWith("alias:")) throw new ToolError("NOT_FOUND", `no custom emoji named ${name} (for a standard emoji, pass the Unicode character)`, 404);
        const version = Bun.hash(url).toString(36); // the same name can be re-uploaded with another image
        const d = await download(url, `slack/emoji/${safeName(name)}-${version}${extname(new URL(url).pathname)}`);
        return new WithImages({ kind: "custom", name, ...d }, inlineImages([d]));
      },
    },

    get_avatar: {
      description: "Get a user's avatar as an image file.",
      inputSchema: {
        user_id: userId,
        size: z.number().int().refine((n) => [24, 32, 48, 72, 192, 512].includes(n), "must be 24, 32, 48, 72, 192 or 512").optional().describe("Default 192"),
      },
      handler: async (a: { user_id: string; size?: number }) => {
        const u = await slack.user(a.user_id);
        const size = a.size ?? 192;
        const url = u.profile?.[`image_${size}`];
        if (typeof url !== "string") throw new ToolError("NOT_FOUND", "the user has no avatar of that size", 404);
        const ext = extname(new URL(url).pathname) || ".png";
        const d = await download(url, `slack/avatars/${u.id}-${Bun.hash(url).toString(36)}-${size}${ext}`);
        return new WithImages({ user_id: u.id, username: u.name ?? null, display_name: userName(u), is_bot: !!u.is_bot, ...d }, inlineImages([d]));
      },
    },

    wake_pending: {
      description: "Read wake events spooled by `slack listen` that are not acknowledged yet (oldest first). Does not consume them; use wake_ack.",
      inputSchema: { limit: z.number().int().min(1).max(200).optional().describe("Default 50, max 200") },
      handler: async ({ limit }: { limit?: number }) => {
        const lines = pendingLines();
        const n = limit ?? 50;
        return { events: lines.slice(0, n).map((l) => l.event), remaining: Math.max(0, lines.length - n) };
      },
    },

    wake_ack: {
      description: "Acknowledge wake events up to and including the given message_id and channel_id (from wake_pending).",
      inputSchema: { up_to_message_id: messageTs, channel_id: channelId.optional().describe("Needed only if two channels have the same message_id") },
      handler: async (a: { up_to_message_id: string; channel_id?: string }) => {
        const lines = pendingLines();
        const idx = lines.findIndex((l) => l.event?.message_id === a.up_to_message_id && (!a.channel_id || l.event?.channel_id === a.channel_id));
        if (idx < 0) throw new ToolError("NOT_FOUND", "message_id is not among pending wake events", 404);
        writeCursor(lines[idx]!.end);
        return { acked: idx + 1, remaining: lines.length - idx - 1 };
      },
    },
  };

  return { tools, me, scan, readToLatest, latestReply, sendMessage, sendDm };
}
