// Slack watermarks. Same SQLite file as Discord, separate tables: Slack ids are only unique within a workspace,
// message ids are timestamps, and threads have their own watermark.

import { StateDB } from "../db.ts";
import { maxTs, tsAfter } from "./text.ts";

const MAX_TRACKED_THREADS = 50;

interface Row {
  last_read_ts: string;
  baseline_ts: string | null;
}

export class SlackState extends StateDB {
  constructor(path: string) {
    super(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS slack_read_state (
        team_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL DEFAULT '',
        last_read_ts TEXT NOT NULL,
        baseline_ts TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (team_id, channel_id, thread_ts)
      );
      CREATE TABLE IF NOT EXISTS slack_threads (
        team_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        active_at INTEGER NOT NULL,
        PRIMARY KEY (team_id, channel_id, thread_ts)
      );
    `);
  }

  private row(team: string, channel: string, thread: string): Row | null {
    return (
      this.db
        .query<Row, [string, string, string]>(
          "SELECT last_read_ts, baseline_ts FROM slack_read_state WHERE team_id = ? AND channel_id = ? AND thread_ts = ?",
        )
        .get(team, channel, thread) ?? null
    );
  }

  /** The stored watermark of a channel, or of one thread. */
  watermark(team: string, channel: string, thread = ""): string | null {
    return this.row(team, channel, thread)?.last_read_ts ?? null;
  }

  /** Where reading a thread starts: its own watermark, but never before the channel's baseline. */
  threadWatermark(team: string, channel: string, thread: string): string | null {
    const base = this.row(team, channel, "")?.baseline_ts ?? null;
    const own = this.watermark(team, channel, thread);
    return base && own ? maxTs(base, own) : (own ?? base);
  }

  /** Advance (never backwards) and return the resulting watermark. */
  advanceTs(team: string, channel: string, ts: string, thread = ""): string {
    return this.db.transaction(() => {
      const cur = this.watermark(team, channel, thread);
      if (cur && !tsAfter(ts, cur)) return cur;
      this.db
        .query(
          `INSERT INTO slack_read_state (team_id, channel_id, thread_ts, last_read_ts, baseline_ts, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
           ON CONFLICT(team_id, channel_id, thread_ts) DO UPDATE SET last_read_ts = excluded.last_read_ts, updated_at = excluded.updated_at`,
        )
        .run(team, channel, thread, ts, thread ? null : ts, new Date().toISOString());
      return ts;
    })();
  }

  /** Replies up to `ts` in any thread of the channel count as read. The channel row must exist. */
  setBaseline(team: string, channel: string, ts: string): void {
    const cur = this.row(team, channel, "")?.baseline_ts;
    if (cur && !tsAfter(ts, cur)) return;
    this.db.query("UPDATE slack_read_state SET baseline_ts = ? WHERE team_id = ? AND channel_id = ? AND thread_ts = ''").run(ts, team, channel);
  }

  /** Remember a thread the bot posted in, so `check --threads` keeps following it. */
  trackThread(team: string, channel: string, thread: string): void {
    this.db
      .query(
        `INSERT INTO slack_threads (team_id, channel_id, thread_ts, active_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(team_id, channel_id, thread_ts) DO UPDATE SET active_at = excluded.active_at`,
      )
      .run(team, channel, thread, Date.now());
  }

  /** The most recently used tracked threads of a channel. */
  trackedThreads(team: string, channel: string): string[] {
    return this.db
      .query<{ thread_ts: string }, [string, string, number]>(
        "SELECT thread_ts FROM slack_threads WHERE team_id = ? AND channel_id = ? ORDER BY active_at DESC LIMIT ?",
      )
      .all(team, channel, MAX_TRACKED_THREADS)
      .map((r) => r.thread_ts);
  }
}
