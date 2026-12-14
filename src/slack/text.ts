// Slack text: ids and timestamps, outgoing mention safety, incoming markup -> readable text.

import { z } from "zod";
import { splitMessage } from "../media.ts";

export const channelId = z.string().regex(/^[CGD][A-Z0-9]{2,}$/, "must be a Slack channel id (C…, G… or D…)");
export const userId = z.string().regex(/^[UW][A-Z0-9]{2,}$/, "must be a Slack user id (U… or W…)");
export const messageTs = z.string().regex(/^\d{1,12}\.\d{6}$/, 'must be a message ts like "1712345678.000100"');

export const MAX_TEXT = 4000;

/** Slack ts as an integer of microseconds (string comparison and floats are both unsafe). */
export function tsValue(ts: string): bigint {
  const [sec, frac = ""] = ts.split(".");
  return BigInt(sec!) * 1_000_000n + BigInt(frac.padEnd(6, "0").slice(0, 6));
}
export const tsAfter = (a: string, b: string) => tsValue(a) > tsValue(b);
export const maxTs = (a: string, b: string) => (tsAfter(b, a) ? b : a);
export const byTsAsc = (a: { ts: string }, b: { ts: string }) => (a.ts === b.ts ? 0 : tsAfter(a.ts, b.ts) ? 1 : -1);
export const tsFromMs = (ms: number) => `${Math.floor(ms / 1000)}.${String(Math.floor((ms % 1000) * 1000)).padStart(6, "0")}`;
export const tsToIso = (ts: string) => new Date(Number(tsValue(ts) / 1000n)).toISOString();

// ---- outgoing ----

export interface MentionPolicy {
  /** Only these users may be pinged. undefined = user mentions work as usual */
  users?: string[];
  names?: Map<string, string>;
}

const USER_TOKEN = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/;
/** Markup that is passed through: users, channels, links and dates. Everything else in <…> is escaped, including <!here> etc. */
const SAFE_TOKEN = /<(?:@[UW][A-Z0-9]+(?:\|[^<>]*)?|#[CG][A-Z0-9]+(?:\|[^<>]*)?|(?:https?:\/\/|mailto:)[^<>\s|]+(?:\|[^<>]*)?|!date\^[^<>]*)>/g;

const escapeText = (s: string) =>
  s
    .replace(/&(?!(?:amp|lt|gt);)/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

/** Escape control characters, keeping only safe markup. Broadcast and user-group mentions never survive. */
export function safeText(text: string, policy: MentionPolicy = {}): string {
  let out = "";
  let pos = 0;
  for (const m of text.matchAll(SAFE_TOKEN)) {
    out += escapeText(text.slice(pos, m.index));
    pos = m.index + m[0].length;
    const user = m[0].match(USER_TOKEN)?.[1];
    out += user && policy.users && !policy.users.includes(user) ? `@${escapeText(policy.names?.get(user) ?? user)}` : m[0].replace(/&(?!(?:amp|lt|gt);)/g, "&amp;");
  }
  return out + escapeText(text.slice(pos));
}

/** Split and make safe; every chunk stays within Slack's limit after escaping. */
export function safeChunks(text: string, policy: MentionPolicy = {}, max = MAX_TEXT): string[] {
  for (let room = max; ; room = Math.floor(room * 0.8)) {
    const chunks = splitMessage(text, room).map((c) => safeText(c, policy));
    if (chunks.every((c) => c.length <= max) || room < max / 8) return chunks;
  }
}

/** A zero-width space keeps Slack from turning the word into a ping. */
const defused = (word: string) => `@\u200b${word}`;
/** Some surfaces (mrkdwn blocks, file comments) also parse a plain "@here". */
export const defuseWords = (s: string) => s.replace(/@(here|channel|everyone)\b/g, (_, w) => defused(w));

/** Remove broadcast / user-group pings (and disallowed user pings) anywhere inside Block Kit JSON. */
export function safeBlocks<T>(value: T, policy: MentionPolicy = {}): T {
  if (Array.isArray(value)) return value.map((v) => safeBlocks(v, policy)) as T;
  if (!value || typeof value !== "object") return value;
  const o = value as Record<string, unknown>;
  const name = (u: string) => policy.names?.get(u) ?? u;
  if (o.type === "broadcast") return { type: "text", text: defused(String(o.range ?? "channel")) } as T;
  if (o.type === "usergroup") return { type: "text", text: defused("group") } as T;
  if (o.type === "user" && typeof o.user_id === "string" && policy.users && !policy.users.includes(o.user_id)) {
    return { type: "text", text: `@${name(o.user_id)}` } as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === "text" && typeof v === "string" && (o.type === "mrkdwn" || o.type === "markdown")) {
      out[k] = defuseWords(v)
        .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, (_, w) => defused(w))
        .replace(/<!subteam\^[^>]*>/g, defused("group"))
        .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (raw, u) => (policy.users && !policy.users.includes(u) ? `@${name(u)}` : raw));
    } else out[k] = safeBlocks(v, policy);
  }
  return out as T;
}

/** User ids mentioned in text or blocks (to resolve names when pings are restricted). */
export function mentionedUsers(...values: unknown[]): string[] {
  const s = values.map((v) => (typeof v === "string" ? v : (JSON.stringify(v) ?? ""))).join("\n");
  return [...new Set([...s.matchAll(/<@([UW][A-Z0-9]+)|"user_id":"([UW][A-Z0-9]+)"/g)].map((m) => (m[1] ?? m[2])!))];
}

// ---- incoming ----

export interface SlackNames {
  users: Map<string, string>;
  channels: Map<string, string>;
}

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Replace Slack markup (mentions, links, dates, entities) with readable text. */
export function readableText(text: string, names: SlackNames): string {
  return unescape(
    text.replace(/<([^<>]+)>/g, (raw, body: string) => {
      const bar = body.indexOf("|");
      const [target, label] = bar < 0 ? [body, ""] : [body.slice(0, bar), body.slice(bar + 1)];
      if (/^@[UW]/.test(target)) return `@${names.users.get(target.slice(1)) ?? (label || target.slice(1))}`;
      if (/^#[CG]/.test(target)) return `#${label || (names.channels.get(target.slice(1)) ?? target.slice(1))}`;
      if (/^!(here|channel|everyone)$/.test(target)) return `@${target.slice(1)}`;
      if (target.startsWith("!subteam^")) return label ? `@${label.replace(/^@/, "")}` : `@${target.slice(9)}`;
      if (target.startsWith("!")) return label || raw;
      const url = target.replace(/^mailto:/, "");
      return label && label !== url ? `${label} (${url})` : url;
    }),
  );
}

/** Reaction name for the API: `thumbsup`, `:thumbsup:`, `wave::skin-tone-3`. Returns null for a Unicode emoji. */
export function reactionName(input: string): string | null {
  const name = input.trim().replace(/^:/, "").replace(/:$/, "").toLowerCase();
  if (!name || /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3|\s/u.test(name)) return null;
  return name;
}
