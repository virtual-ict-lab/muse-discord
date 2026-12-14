// One-shot Slack commands: check (alias poll), ack, send. Same contract and exit codes as the Discord ones.

import { readFileSync } from "node:fs";
import { z } from "zod";
import { EXIT_EMPTY, type CommandDef } from "../commands.ts";
import { ToolError } from "../discord.ts";
import type { SlackState } from "./state.ts";
import { channelId, messageTs, userId } from "./text.ts";
import { blockSchema, type SendOptions, type SlackRuntime } from "./tools.ts";

export function createSlackCommands({ db, runtime }: { db: SlackState; runtime: SlackRuntime }): Record<string, CommandDef> {
  const check: CommandDef = {
    description:
      "Check for new messages after each watermark (one shot, for cron). Prints JSON; exit 0. " +
      `With --exit-nonzero-on-empty, exits ${EXIT_EMPTY} when nothing new (errors exit 1). ` +
      "Advances watermarks to what it printed unless --peek (then confirm later with ack). " +
      "Channels: --channel (repeatable / comma-separated), else MUSE_SLACK_CHANNEL_IDS, else every conversation the bot is in.",
    inputSchema: {
      channel: z.array(channelId).optional().describe("Channel ids"),
      threads: z.boolean().optional().describe("Also check thread replies (threads started in the last 7 days, and ones the bot replied in)"),
      peek: z.boolean().optional().describe("Do not advance watermarks (first-time initialization is still saved)"),
      limit: z.number().int().min(1).max(100).optional().describe("Max messages per channel or thread (default 50)"),
      include_own: z.boolean().optional().describe("Include the bot's own messages (default false)"),
      exit_nonzero_on_empty: z.boolean().optional().describe(`Exit ${EXIT_EMPTY} when there is nothing new`),
    },
    run: async (a: { channel?: string[]; threads?: boolean; peek?: boolean; limit?: number; include_own?: boolean; exit_nonzero_on_empty?: boolean }) => {
      let channels = a.channel ?? [];
      if (channels.length === 0) {
        channels = (process.env.MUSE_SLACK_CHANNEL_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        for (const id of channels) channelId.parse(id);
      }
      const peek = a.peek ?? false;
      const r = await runtime.scan({ channels, threads: a.threads, peek, limit: a.limit ?? 50, includeOwn: a.include_own ?? false });
      const empty = r.total === 0;
      return {
        data: {
          status: empty ? "empty" : "new",
          new_count: r.total,
          acked: !peek,
          channels: r.channels,
          initialized_channels: r.initialized,
          skipped_channels: r.skipped,
        },
        exitCode: empty && a.exit_nonzero_on_empty ? EXIT_EMPTY : 0,
      };
    },
  };

  const ack: CommandDef = {
    description:
      "Advance watermarks (never backwards). Either --channel + --up-to <message ts> (+ --thread-ts for a thread), --channel + --latest " +
      "(skips everything up to now, thread replies included), or --from <file|-> with the JSON printed by `check --peek`.",
    inputSchema: {
      channel: z.array(channelId).optional(),
      up_to: messageTs.optional().describe("Message ts to advance to (single --channel)"),
      thread_ts: messageTs.optional().describe("With --up-to: the thread to advance"),
      latest: z.boolean().optional().describe("Advance to the latest message"),
      from: z.string().optional().describe('Path to `check --peek` output, or "-" for stdin'),
    },
    run: async (a: { channel?: string[]; up_to?: string; thread_ts?: string; latest?: boolean; from?: string }) => {
      const modes = [a.from !== undefined, a.up_to !== undefined, a.latest === true].filter(Boolean).length;
      if (modes !== 1) throw new ToolError("INVALID_ARGUMENT", "give exactly one of --up-to, --latest, --from");
      if (a.thread_ts && a.up_to === undefined) throw new ToolError("INVALID_ARGUMENT", "--thread-ts goes with --up-to");
      const { team_id } = await runtime.me();
      const acked: object[] = [];
      const record = (channel_id: string, thread_ts: string | null, previous: string | null, now: string) =>
        acked.push({ channel_id, thread_ts, previous, last_read_message_id: now, moved: now !== previous });
      const advance = (channel: string, thread: string | null, ts: string) =>
        record(channel, thread, db.watermark(team_id, channel, thread ?? ""), db.advanceTs(team_id, channel, ts, thread ?? ""));

      if (a.from !== undefined) {
        if (a.channel?.length) throw new ToolError("INVALID_ARGUMENT", "--from cannot be combined with --channel");
        let parsed: any;
        try {
          parsed = JSON.parse(a.from === "-" ? await Bun.stdin.text() : readFileSync(a.from, "utf8"));
        } catch (e) {
          throw new ToolError("INVALID_ARGUMENT", `--from: not valid JSON (${(e as Error).message})`);
        }
        if (!Array.isArray(parsed?.channels)) throw new ToolError("INVALID_ARGUMENT", "--from: expected the output of `check` (a channels array)");
        // Validate everything first, so a bad entry doesn't leave a half-applied ack
        const entries = parsed.channels
          .filter((c: any) => c?.ack_to)
          .map((c: any) => {
            if (c.team_id !== team_id) throw new ToolError("INVALID_ARGUMENT", `--from: ${c.channel_id} is from workspace ${c.team_id}, but the token is for ${team_id}`);
            return { channel: channelId.parse(c.channel_id), thread: c.thread_ts ? messageTs.parse(c.thread_ts) : null, ts: messageTs.parse(c.ack_to) };
          });
        for (const e of entries) advance(e.channel, e.thread, e.ts);
      } else {
        const ids = [...new Set(a.channel ?? [])];
        if (ids.length === 0) throw new ToolError("INVALID_ARGUMENT", "--channel is required");
        if (a.up_to !== undefined) {
          if (ids.length !== 1) throw new ToolError("INVALID_ARGUMENT", "--up-to takes exactly one --channel");
          advance(ids[0]!, a.thread_ts ?? null, a.up_to);
        } else {
          for (const id of ids) {
            const previous = db.watermark(team_id, id);
            record(id, null, previous, await runtime.readToLatest(id, true));
          }
        }
      }
      return { data: { acked }, exitCode: 0 };
    },
  };

  const send: CommandDef = {
    description:
      "Send one message. --text - reads stdin. --file uploads (repeatable), --blocks takes Block Kit JSON. " +
      "--reply-to / --thread-ts post into that message's thread; --user <id|name> sends a DM instead. " +
      "Prints {message_id, channel_id, thread_ts}. @here / @channel / @everyone and user groups never ping.",
    inputSchema: {
      channel: channelId.optional().describe("Target channel"),
      user: z.string().min(1).optional().describe("DM this member (user id or name) instead of posting to a channel"),
      text: z.string().min(1).optional().describe('Message body (Slack mrkdwn), or "-" for stdin'),
      file: z.array(z.string().min(1)).max(10).optional().describe("File to upload (repeatable)"),
      blocks: z.array(blockSchema).max(50).optional().describe('Block Kit JSON, e.g. {"type":"divider"}'),
      reply_to: messageTs.optional().describe("Message ts to reply to (in its thread)"),
      thread_ts: messageTs.optional().describe("Thread to post into"),
      reply_broadcast: z.boolean().optional().describe("Also show the reply in the channel"),
      mention_users: z.array(userId).max(100).optional().describe("Only these user ids get pinged"),
    },
    run: async (a: Omit<SendOptions, "files"> & { channel?: string; user?: string; text?: string; file?: string[]; reply_to?: string }) => {
      if (a.user && (a.channel || a.reply_to || a.thread_ts)) throw new ToolError("INVALID_ARGUMENT", "--user cannot be combined with --channel, --reply-to or --thread-ts");
      if (!a.channel && !a.user) throw new ToolError("INVALID_ARGUMENT", "--channel or --user is required");
      if (a.reply_to && a.thread_ts) throw new ToolError("INVALID_ARGUMENT", "give only one of --reply-to and --thread-ts");
      const thread = a.reply_to ?? a.thread_ts;
      if (a.reply_broadcast && !thread) throw new ToolError("INVALID_ARGUMENT", "--reply-broadcast needs --reply-to or --thread-ts");
      const text = a.text === "-" ? (await Bun.stdin.text()).replace(/\n$/, "") : a.text;
      if (text !== undefined && !text.trim()) throw new ToolError("INVALID_ARGUMENT", "text is empty");
      const o: SendOptions = { thread_ts: thread, reply_broadcast: a.reply_broadcast, blocks: a.blocks, files: a.file, mention_users: a.mention_users };
      return { data: a.user ? await runtime.sendDm(a.user, text, o) : await runtime.sendMessage(a.channel!, text, o), exitCode: 0 };
    },
  };

  return { check, poll: check, ack, send };
}
