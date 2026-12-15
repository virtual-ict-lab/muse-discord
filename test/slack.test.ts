// E2E for `muse-discord slack …` against a fake Slack.
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readableText, reactionName, safeBlocks, safeChunks, safeText, tsAfter, tsToIso } from "../src/slack/text.ts";
import { slackTrigger } from "../src/slack/listen.ts";
import { ALICE, APP_ID, APP_TOKEN, BOB, BOT, BOT_TOKEN, CLIENT_SECRET, CONFIG_TOKEN, FakeSlack, GENERAL, OTHER, RANDOM, TEAM } from "./fake-slack.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const TEST_DIR = ".test-data-cli/slack";
let fake: FakeSlack;
let dir: string;
let n = 0;

const SECRETS = [BOT_TOKEN, APP_TOKEN, CONFIG_TOKEN, CLIENT_SECRET];
const env = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH ?? "",
  HOME: `${ROOT}${dir}/home`,
  BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  DISCORD_MCP_DB: `${dir}/state.sqlite`,
  DISCORD_MCP_MEDIA_DIR: `${dir}/media`,
  SLACK_WAKE_SPOOL_PATH: `${dir}/spool.jsonl`,
  SLACK_WAKE_CURSOR_PATH: `${dir}/cursor.json`,
  SLACK_LISTEN_STATE_PATH: `${dir}/listen.json`,
  ...fake.env,
  ...extra,
});

async function run(args: string[], o: { env?: Record<string, string>; stdin?: string } = {}) {
  const proc = Bun.spawn([process.execPath, "run", "src/server.ts", "slack", ...args], {
    cwd: ROOT,
    env: env(o.env),
    stdin: new Blob([o.stdin ?? ""]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  for (const s of SECRETS) expect(out + err).not.toContain(s);
  return { code: await proc.exited, out, err, json: JSON.parse(args[0] === "help" ? "null" : out) };
}
/** Run with the bot token registered through the environment. */
const cli = (args: string[], stdin?: string) => run(args, { env: { SLACK_BOT_TOKEN: BOT_TOKEN }, stdin });
const contents = (r: { json: any }) => r.json.channels.flatMap((c: any) => c.messages.map((m: any) => m.content));
const configFile = () => `${ROOT}${dir}/home/.muse/slack.json`;

beforeEach(() => {
  fake = new FakeSlack();
  dir = `${TEST_DIR}/${process.pid}-${n++}`;
  mkdirSync(`${ROOT}${dir}`, { recursive: true });
});
afterEach(() => fake.stop());
afterAll(() => rmSync(`${ROOT}${TEST_DIR}`, { recursive: true, force: true }));

describe("text", () => {
  test("ts comparison is numeric", () => {
    expect(tsAfter("1712345678.000200", "1712345678.000100")).toBe(true);
    expect(tsAfter("999999999.000000", "1712345678.000100")).toBe(false);
    expect(tsToIso("1712345678.123456")).toBe("2024-04-05T19:34:38.123Z");
  });

  test("safeText keeps users, channels and links; broadcasts and stray markup are escaped", () => {
    expect(safeText("a < b && c > d")).toBe("a &lt; b &amp;&amp; c &gt; d");
    expect(safeText("&lt;ok&gt;")).toBe("&lt;ok&gt;");
    expect(safeText("<@U0ALICE> <#C0GENERAL> <https://x.y/?a=1&b=2|link>")).toBe("<@U0ALICE> <#C0GENERAL> <https://x.y/?a=1&amp;b=2|link>");
    for (const bad of ["<!here>", "<!channel|x>", "<!everyone>", "<!subteam^S1>", "<!subteam^S1|@g>"]) expect(safeText(bad)).not.toContain("<");
    expect(safeText("<@U0ALICE> <@U0BOB>", { users: ["U0BOB"], names: new Map([["U0ALICE", "Alice"]]) })).toBe("@Alice <@U0BOB>");
  });

  test("safeChunks stays within the limit after escaping", () => {
    const chunks = safeChunks("&".repeat(6000));
    expect(chunks.every((c) => c.length <= 4000)).toBe(true);
    expect(chunks.join("").replaceAll("&amp;", "&")).toBe("&".repeat(6000));
  });

  test("safeBlocks defuses pings at any depth", () => {
    const out = JSON.stringify(
      safeBlocks([
        { type: "section", text: { type: "mrkdwn", text: "<!here> @channel <!subteam^S1> <@U0ALICE>" }, fields: [{ type: "mrkdwn", text: "<!everyone>" }] },
        { type: "rich_text", elements: [{ type: "rich_text_section", elements: [{ type: "broadcast", range: "here" }, { type: "usergroup", usergroup_id: "S1" }] }] },
      ]),
    );
    expect(out).not.toMatch(/<!|@(here|channel|everyone)|"broadcast"|"usergroup"/);
    expect(out).toContain("<@U0ALICE>");
  });

  test("readableText and reactionName", () => {
    const names = { users: new Map([["U1", "Ann"]]), channels: new Map([["C1", "dev"]]) };
    expect(readableText("<@U1> in <#C1> &amp; <#C2|ops>: <https://a.b|doc> <!here> <!subteam^S1|@eng> 1 &lt; 2", names)).toBe("@Ann in #dev & #ops: doc (https://a.b) @here @eng 1 < 2");
    expect(reactionName(":thumbsup:")).toBe("thumbsup");
    expect(reactionName("wave::skin-tone-3")).toBe("wave::skin-tone-3");
    expect(reactionName(":了解:")).toBe("了解");
    expect(reactionName("👍")).toBeNull();
  });
});

describe("setup", () => {
  test("manifest: socket mode, DM tab, scopes, and a link that carries the same JSON", async () => {
    const r = await run(["manifest", "--name", "helper", "--out", `${dir}/m.json`]);
    const m = r.json.manifest;
    expect(m.settings.socket_mode_enabled).toBe(true);
    expect(m.features.app_home).toMatchObject({ messages_tab_enabled: true, messages_tab_read_only_enabled: false });
    expect(m.display_information.name).toBe("helper");
    expect(m.oauth_config.scopes.bot).toContain("chat:write");
    expect(JSON.parse(new URL(r.json.create_url).searchParams.get("manifest_json")!)).toEqual(m);
    expect(JSON.parse(readFileSync(`${ROOT}${dir}/m.json`, "utf8"))).toEqual(m);
    expect(fake.calls).toEqual([]);
  });

  test("create_app then auth: saved 0600, nothing secret printed, commands work from the file", async () => {
    const created = await run(["create_app"], { stdin: CONFIG_TOKEN });
    expect(created.json).toMatchObject({ app_id: APP_ID, app_token: "saved" });
    expect(fake.calls.map((c) => c.method)).toEqual(["apps.manifest.validate", "apps.manifest.create"]);
    expect(statSync(configFile()).mode & 0o777).toBe(0o600);
    expect(readFileSync(configFile(), "utf8")).not.toContain(CLIENT_SECRET);
    expect(readFileSync(configFile(), "utf8")).not.toContain(CONFIG_TOKEN);

    const auth = await run(["auth"], { stdin: `${BOT_TOKEN}\n` });
    expect(auth.json).toMatchObject({ bot_token: "saved", app_token: "unchanged", team_id: TEAM });
    expect(JSON.parse(readFileSync(configFile(), "utf8"))).toMatchObject({ bot_token: BOT_TOKEN, app_token: APP_TOKEN, ...BOT });
    expect(statSync(configFile()).mode & 0o777).toBe(0o600);
    expect((await run(["whoami"])).json).toMatchObject({ id: BOT.user_id, team_id: TEAM });

    const again = await run(["create_app"], { stdin: CONFIG_TOKEN });
    expect(again.code).toBe(1);
    expect(fake.called("apps.manifest.create").length).toBe(1);

    expect((await run(["auth_status"])).json).toMatchObject({ bot_token: { valid: true, source: "file" }, app_token: { configured: true } });
    expect((await run(["logout"])).json.deleted).toBe(true);
    expect(existsSync(configFile())).toBe(false);
    expect((await run(["whoami"])).json.error.code).toBe("MISSING_TOKEN");
  });

  test("create_app reports manifest errors and a missing app token", async () => {
    fake.failures.set("apps.manifest.validate", "invalid_manifest");
    expect((await run(["create_app"], { stdin: CONFIG_TOKEN })).json.error.slack_error).toBe("invalid_manifest");
    expect(fake.called("apps.manifest.create")).toEqual([]);
    fake.failures.clear();
    fake.generateAppToken = false;
    expect((await run(["create_app"], { stdin: CONFIG_TOKEN })).json.app_token).toBe("missing");
  });

  test("auth saves nothing when a token is invalid, of another kind, or from another app", async () => {
    const secret = "xoxp-user-secret";
    for (const stdin of ["", "xoxb-wrong", `${BOT_TOKEN} xapp-1-${APP_ID}-wrong`, secret]) {
      const r = await run(["auth"], { stdin });
      expect(r.code).toBe(1);
      expect(r.out + r.err).not.toContain(secret);
    }
    fake.botAppId = "A0ELSE";
    expect((await run(["auth"], { stdin: `${BOT_TOKEN} ${APP_TOKEN}` })).json.error.message).toContain("nothing was saved");
    expect(existsSync(configFile())).toBe(false);
  });

  test("tokens are not accepted as options; missing scopes are reported", async () => {
    expect((await run(["auth", "--bot-token", "x"])).code).toBe(1);
    fake.scopes = fake.scopes.filter((s) => s !== "pins:write");
    expect((await run(["auth"], { stdin: BOT_TOKEN })).json.missing_scopes).toEqual(["pins:write"]);
  });
});

describe("check / ack", () => {
  test("first run only records; then peek -> ack -> empty (exit 3)", async () => {
    fake.post(GENERAL, ALICE, "old");
    const first = await cli(["check", "--peek", "--exit-nonzero-on-empty"]);
    expect(first.code).toBe(3);
    expect(first.json.initialized_channels).toEqual([GENERAL, RANDOM]);

    fake.post(GENERAL, ALICE, `hey <@${BOT.user_id}> see <#${RANDOM}>`);
    fake.post(GENERAL, BOT.user_id, "mine", { bot_id: BOT.bot_id });
    fake.post(GENERAL, BOB, "joined", { subtype: "channel_join" });
    const peek = await cli(["check", "--peek", "--exit-nonzero-on-empty"]);
    expect(peek.code).toBe(0);
    expect(peek.json.new_count).toBe(1);
    const c = peek.json.channels[0];
    expect(c).toMatchObject({ channel_id: GENERAL, channel_name: "general", channel_type: "public_channel", team_id: TEAM, thread_ts: null });
    expect(c.messages[0]).toMatchObject({ author: { id: ALICE, name: "Alice", is_bot: false }, mentions_bot: true, content_readable: "hey @muse see #random" });
    expect(c.ack_to).toBe(fake.messages.get(GENERAL)!.at(-1)!.ts);

    expect((await cli(["check", "--peek"])).json.new_count).toBe(1);
    expect((await cli(["ack", "--from", "-"], peek.out)).json.acked).toMatchObject([{ channel_id: GENERAL, moved: true }]);
    expect((await cli(["ack", "--from", "-"], peek.out)).json.acked[0].moved).toBe(false);
    expect((await cli(["check", "--exit-nonzero-on-empty"])).code).toBe(3);
  });

  test("a backlog over several pages comes oldest first; --limit leaves the rest for the next run", async () => {
    await cli(["check"]);
    fake.historyPage = 2;
    for (let i = 0; i < 7; i++) fake.post(GENERAL, ALICE, `m${i}`);
    const a = await cli(["check", "--channel", GENERAL, "--limit", "4"]);
    expect(contents(a)).toEqual(["m0", "m1", "m2", "m3"]);
    expect(a.json.channels[0].truncated).toBe(true);
    expect(contents(await cli(["check", "--channel", GENERAL]))).toEqual(["m4", "m5", "m6"]);
  });

  test("too many unread: reported, nothing acked", async () => {
    await cli(["check"]);
    fake.historyPage = 1;
    for (let i = 0; i < 11; i++) fake.post(GENERAL, ALICE, `m${i}`);
    const r = await cli(["check", "--channel", GENERAL]);
    expect(r.json.skipped_channels).toMatchObject([{ channel_id: GENERAL, reason: "too_many_unread" }]);
    fake.historyPage = 200;
    expect(contents(await cli(["check", "--channel", GENERAL])).length).toBe(11);
  });

  test("thread replies: separate entries with their own watermark", async () => {
    const root = fake.post(GENERAL, ALICE, "root");
    fake.post(GENERAL, BOB, "reply before watching", { thread_ts: root.ts, ts: `${Number(root.ts.split(".")[0]) - 10}.000001` });
    await cli(["check", "--channel", GENERAL]);
    await Bun.sleep(1100); // the baseline is wall-clock time; fake ts have 1 s resolution
    fake.post(GENERAL, BOB, "r1", { thread_ts: root.ts });
    fake.post(GENERAL, BOB, "r2", { thread_ts: root.ts });
    expect((await cli(["check", "--channel", GENERAL])).json.new_count).toBe(0);

    const peek = await cli(["check", "--channel", GENERAL, "--threads", "--peek"]);
    expect(peek.json.channels).toMatchObject([{ channel_id: GENERAL, thread_ts: root.ts, new_count: 2 }]);
    expect(contents(peek)).toEqual(["r1", "r2"]);
    fake.post(GENERAL, ALICE, "top");
    expect((await cli(["ack", "--from", "-"], peek.out)).json.acked[0].thread_ts).toBe(root.ts);
    fake.post(GENERAL, BOB, "r3", { thread_ts: root.ts });
    expect(contents(await cli(["check", "--channel", GENERAL, "--threads"]))).toEqual(["top", "r3"]);
    expect((await cli(["check", "--channel", GENERAL, "--threads"])).json.new_count).toBe(0);
  });

  test("an old thread is followed once the bot replied in it; a broadcast reply is reported once", async () => {
    const root = fake.post(GENERAL, ALICE, "ancient", { ts: `${Math.floor(Date.now() / 1000) - 30 * 86400}.000001` });
    await cli(["check"]);
    await cli(["send", "--channel", GENERAL, "--thread-ts", root.ts, "--text", "on it"]);
    await Bun.sleep(1100);
    fake.post(GENERAL, BOB, "thanks", { thread_ts: root.ts });
    fake.post(GENERAL, BOB, "also here", { thread_ts: root.ts, subtype: "thread_broadcast" });
    const r = await cli(["check", "--threads"]);
    expect(contents(r).sort()).toEqual(["also here", "thanks"]);
  });

  test("ack --latest also skips thread replies", async () => {
    const root = fake.post(GENERAL, ALICE, "root");
    await cli(["check"]);
    fake.post(GENERAL, ALICE, "x");
    fake.post(GENERAL, BOB, "r", { thread_ts: root.ts });
    await Bun.sleep(1100);
    await cli(["ack", "--channel", GENERAL, "--latest"]);
    expect((await cli(["check", "--threads"])).json.new_count).toBe(0);
  });

  test("unreadable channels are skipped; a DM opened later is read from its first message", async () => {
    const r = await cli(["check", "--channel", `${OTHER},C0NOPE`]);
    expect(r.json.skipped_channels).toMatchObject([{ channel_id: OTHER, reason: "not_in_channel" }, { channel_id: "C0NOPE", reason: "not_found" }]);
    await Bun.sleep(1100);
    fake.addChannel({ id: "D0ALICE", is_im: true, user: ALICE });
    fake.post("D0ALICE", ALICE, "hello bot");
    const dm = await cli(["check"]);
    expect(dm.json.channels).toMatchObject([{ channel_id: "D0ALICE", channel_type: "im", channel_name: "Alice" }]);
  });

  test("an empty channel (Slackbot DM) does not break later checks, even with a stored 0.000000 watermark", async () => {
    fake.addChannel({ id: "D0EMPTY", is_im: true, user: "U0BOB2" });
    const first = await cli(["check"]);
    expect(first.json.initialized_channels).toContain("D0EMPTY");
    expect((await cli(["check"])).code).toBe(0);
    // State written by older versions
    const db = new Database(`${ROOT}${dir}/state.sqlite`);
    db.query("UPDATE slack_read_state SET last_read_ts = '0.000000' WHERE channel_id = 'D0EMPTY'").run();
    db.close();
    fake.post("D0EMPTY", "U0BOB2", "hello bot");
    const after = await cli(["check"]);
    expect(after.json.channels).toMatchObject([{ channel_id: "D0EMPTY", channel_type: "im", new_count: 1 }]);
    expect(contents(after)).toEqual(["hello bot"]);
  });

  test("ack rejects output from another workspace and bad arguments", async () => {
    const foreign = JSON.stringify({ channels: [{ channel_id: GENERAL, team_id: "T0ELSE", ack_to: "1.000001" }] });
    expect((await cli(["ack", "--from", "-"], foreign)).json.error.code).toBe("INVALID_ARGUMENT");
    expect((await cli(["ack", "--channel", GENERAL])).code).toBe(1);
    expect((await cli(["ack", "--channel", GENERAL, "--up-to", "123"])).code).toBe(1);
  });
});

describe("send", () => {
  test("post, split, reply to a reply goes to the thread root", async () => {
    const r = await cli(["send", "--channel", GENERAL, "--text", "-"], "hi <!here> & <@U0ALICE>\n");
    expect(r.json).toMatchObject({ channel_id: GENERAL, thread_ts: null });
    expect(fake.called("chat.postMessage")[0]!.args.text).toBe("hi &lt;!here&gt; &amp; <@U0ALICE>");
    expect((await cli(["send", "--channel", GENERAL, "--text", "word ".repeat(1500)])).json.message_ids.length).toBe(2);

    const root = fake.post(GENERAL, ALICE, "root");
    const reply = fake.post(GENERAL, BOB, "r", { thread_ts: root.ts });
    expect((await cli(["send", "--channel", GENERAL, "--reply-to", reply.ts, "--text", "ok"])).json.thread_ts).toBe(root.ts);
    expect(fake.called("chat.postMessage").at(-1)!.args.thread_ts).toBe(root.ts);
    expect((await cli(["send", "--channel", GENERAL, "--reply-to", "1.000001", "--text", "x"])).json.error.code).toBe("NOT_FOUND");
  });

  test("--mention-users limits pings; blocks repeat the text", async () => {
    await cli(["send", "--channel", GENERAL, "--text", `<@${ALICE}> <@${BOB}> @here`, "--mention-users", BOB, "--blocks", '{"type":"section","text":{"type":"mrkdwn","text":"<!channel>"}}']);
    const a = fake.called("chat.postMessage")[0]!.args;
    expect(a.text).toBe(`@Alice <@${BOB}> @here`);
    expect(a.blocks.length).toBe(2);
    expect(a.blocks[0].text.text).toBe(`@Alice <@${BOB}> @\u200bhere`);
    expect(JSON.stringify(a.blocks)).not.toContain("<!channel>");
  });

  test("file upload: three steps, no token to the upload URL, path guard", async () => {
    writeFileSync(`${ROOT}${dir}/a.txt`, "aaa");
    writeFileSync(`${ROOT}${dir}/b.txt`, "bb");
    const r = await cli(["send", "--channel", GENERAL, "--text", "files", "--file", `${dir}/a.txt`, "--file", `${dir}/b.txt`]);
    expect(r.json.message_id).toBe(fake.messages.get(GENERAL)!.at(-1)!.ts);
    expect(r.json.attachments.map((f: any) => f.filename)).toEqual(["a.txt", "b.txt"]);
    expect(fake.called("(upload)").map((c) => [c.args.size, c.auth])).toEqual([[3, null], [2, null]]);
    expect(fake.called("files.completeUploadExternal")[0]!.args).toMatchObject({ channel_id: GENERAL, initial_comment: "files" });
    expect(fake.called("chat.postMessage")).toEqual([]);
    expect((await cli(["send", "--channel", GENERAL, "--file", "/etc/hosts"])).json.error.code).toBe("INVALID_ARGUMENT");
  });

  test("DM by name; ambiguous, bot and unknown names fail", async () => {
    expect((await cli(["send", "--user", "alice", "--text", "hi"])).json).toMatchObject({ user_id: ALICE, user_name: "Alice", channel_id: "D0ALICE" });
    expect((await cli(["send", "--user", "bob", "--text", "hi"])).json.user_id).toBe(BOB); // exact match wins over bobby
    expect((await cli(["send", "--user", "bo", "--text", "hi"])).json.error.message).toContain("several members");
    expect((await cli(["send", "--user", BOT.user_id, "--text", "hi"])).json.error.message).toContain("bot");
    expect((await cli(["send", "--user", "zed", "--text", "hi"])).json.error.code).toBe("NOT_FOUND");
  });

  test("errors explain the fix; 429 is retried", async () => {
    expect((await cli(["send", "--channel", OTHER, "--text", "x"])).json.error).toMatchObject({ code: "FORBIDDEN", slack_error: "not_in_channel", message: expect.stringContaining("join_channel") });
    expect((await cli(["join_channel", "--channel-id", OTHER])).json.channel_id).toBe(OTHER);
    fake.rateLimitNext = 1;
    expect((await cli(["send", "--channel", OTHER, "--text", "x"])).code).toBe(0);
  });
});

describe("tools", () => {
  test("reactions, edit, delete, pins", async () => {
    const m = fake.post(GENERAL, ALICE, "hi");
    const at = ["--channel-id", GENERAL, "--message-id", m.ts];
    expect((await cli(["add_reaction", ...at, "--emoji", ":thumbsup:"])).json).toEqual({ ok: true });
    expect((await cli(["add_reaction", ...at, "--emoji", "thumbsup"])).json).toEqual({ ok: true, unchanged: true });
    expect((await cli(["add_reaction", ...at, "--emoji", "👍"])).json.error.code).toBe("INVALID_ARGUMENT");
    expect((await cli(["get_messages", "--channel-id", GENERAL])).json[0].reactions).toEqual([{ emoji: "thumbsup", count: 1, me: true }]);
    expect((await cli(["remove_reaction", ...at, "--emoji", "thumbsup"])).json).toEqual({ ok: true });
    expect((await cli(["pin_message", ...at])).json).toEqual({ ok: true });
    expect((await cli(["edit_message", ...at, "--content", "no"])).json.error.code).toBe("FORBIDDEN");
    const own = (await cli(["send_message", "--channel-id", GENERAL, "--content", "v1"])).json.message_id;
    await cli(["edit_message", "--channel-id", GENERAL, "--message-id", own, "--content", "v2 <!here>"]);
    expect(fake.messages.get(GENERAL)!.at(-1)!.text).toBe("v2 &lt;!here&gt;");
    expect((await cli(["delete_message", "--channel-id", GENERAL, "--message-id", own])).json).toEqual({ ok: true });
  });

  test("get_messages: latest, after, and a thread", async () => {
    const all = Array.from({ length: 5 }, (_, i) => fake.post(GENERAL, ALICE, `m${i}`));
    fake.post(GENERAL, BOB, "in thread", { thread_ts: all[0]!.ts });
    const get = async (...a: string[]) => (await cli(["get_messages", "--channel-id", GENERAL, ...a])).json.map((m: any) => m.content);
    expect(await get("--limit", "2")).toEqual(["m3", "m4"]);
    expect(await get("--limit", "2", "--after", all[0]!.ts)).toEqual(["m1", "m2"]);
    expect(await get("--limit", "2", "--before", all[2]!.ts)).toEqual(["m0", "m1"]);
    expect(await get("--thread-ts", all[0]!.ts)).toEqual(["m0", "in thread"]);
  });

  test("list_unread keeps watermarks; mark_read advances", async () => {
    await cli(["list_unread"]);
    fake.post(GENERAL, ALICE, "a");
    expect(contents(await cli(["list_unread"]))).toEqual(["a"]);
    expect(contents(await cli(["list_unread"]))).toEqual(["a"]);
    await cli(["mark_read", "--channel-id", GENERAL]);
    expect((await cli(["list_unread"])).json.channels).toEqual([]);
  });

  test("members, channels, emoji", async () => {
    expect((await cli(["find_members", "--query", "bo"])).json.members.map((m: any) => m.user_id)).toEqual([BOB, "U0BOB2"]);
    expect((await cli(["list_channels"])).json.channels.length).toBe(2);
    expect((await cli(["list_channels", "--all"])).json.channels.at(-1)).toMatchObject({ id: OTHER, is_member: false });
    expect((await cli(["list_emojis"])).json.emojis[1]).toMatchObject({ name: "fiesta", alias_for: "party" });
    expect((await cli(["get_emoji", "--emoji", ":fiesta:"])).json).toMatchObject({ kind: "custom", bytes: 11 });
    expect(fake.fileRequests.every((r) => r.auth === null)).toBe(true);
  });

  test("fetch_attachment sends the token only to the file host", async () => {
    const file = (id: string, url: string, extra = {}) => ({ id, name: `${id}.png`, mimetype: "image/png", url_private: url, ...extra });
    const m = fake.post(GENERAL, ALICE, "", {
      subtype: "file_share",
      files: [
        file("F1", `${fake.origin}/files/one`),
        file("F2", `${fake.origin}/files/redirect`),
        file("F3", `http://127.0.0.1:${fake.foreign.port}/steal`),
        file("F4", `${fake.origin}/files/ext`, { is_external: true }),
      ],
    });
    const r = await cli(["fetch_attachment", "--channel-id", GENERAL, "--message-id", m.ts]);
    expect(r.json.files.map((f: any) => f.attachment_id)).toEqual(["F1", "F2"]);
    expect(readFileSync(r.json.files[0].path, "utf8")).toBe("image-bytes");
    expect(fake.foreignAuth).toEqual([null]); // the redirect was followed without the token
    expect(r.json.skipped.map((f: any) => f.attachment_id)).toEqual(["F3", "F4"]);
  });

  test("MCP: lists Slack tools but not setup commands", async () => {
    const proc = Bun.spawn([process.execPath, "run", "src/server.ts", "slack"], { cwd: ROOT, env: env({ SLACK_BOT_TOKEN: BOT_TOKEN }), stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const send = (o: object) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
    send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    send({ id: 3, method: "tools/call", params: { name: "whoami", arguments: {} } });
    await proc.stdin.flush();
    let out = "";
    for await (const chunk of proc.stdout) {
      out += new TextDecoder().decode(chunk);
      if (out.includes('"id":3')) break;
    }
    proc.kill();
    const msgs = out.trim().split("\n").map((l) => JSON.parse(l));
    const names = msgs.find((m) => m.id === 2).result.tools.map((t: any) => t.name);
    expect(names).toContain("send_message");
    for (const cmd of ["auth", "create_app", "logout"]) expect(names).not.toContain(cmd);
    expect(JSON.parse(msgs.find((m) => m.id === 3).result.content[0].text).id).toBe(BOT.user_id);
  });
});

describe("listen", () => {
  const procs: Bun.Subprocess[] = [];
  afterEach(() => procs.splice(0).forEach((p) => p.kill("SIGKILL")));

  function listen(extra: Record<string, string> = {}) {
    const proc = Bun.spawn([process.execPath, "run", "src/server.ts", "slack", "listen"], {
      cwd: ROOT,
      env: env({ SLACK_BOT_TOKEN: BOT_TOKEN, SLACK_APP_TOKEN: APP_TOKEN, SLACK_WAKE_CHANNEL_IDS: RANDOM, ...extra }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);
    const l = { proc, out: "" };
    (async () => {
      for await (const c of proc.stdout as ReadableStream<Uint8Array>) l.out += new TextDecoder().decode(c);
    })();
    return l;
  }
  async function until(fn: () => unknown, ms = 5000) {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (fn()) return;
    throw new Error("timed out");
  }
  const spool = () => (existsSync(`${ROOT}${dir}/spool.jsonl`) ? readFileSync(`${ROOT}${dir}/spool.jsonl`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const msg = (channel: string, user: string, text: string, ts: string, extra = {}) => ({ type: "message", channel, channel_type: "channel", user, text, ts, ...extra });

  test("spools triggers once, acks everything, works with wake_pending / wake_ack", async () => {
    const l = listen();
    await until(() => l.out.includes('"ready"'));
    const mention = msg(GENERAL, ALICE, `<@${BOT.user_id}> hi`, "1700000000.000001");
    fake.event(mention, "e1");
    fake.event({ ...mention, type: "app_mention" }, "e2"); // same message, second event type
    fake.event(msg(GENERAL, ALICE, "chatter", "1700000000.000002"), "e3");
    fake.event(msg(RANDOM, BOB, "watched", "1700000000.000003", { thread_ts: "1700000000.000000" }), "e4");
    fake.event(msg("D0ALICE", ALICE, "psst", "1700000000.000004", { channel_type: "im" }), "e5");
    fake.event(msg(RANDOM, BOT.user_id, "own", "1700000000.000005"), "e6");
    fake.event(msg(RANDOM, BOB, "", "1700000000.000006", { subtype: "message_changed" }), "e7");
    await until(() => fake.acks.length === 7);
    expect(fake.acks).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "e7"]);
    expect(spool().map((e) => [e.reason, e.content])).toEqual([["mention", `<@${BOT.user_id}> hi`], ["watched_channel", "watched"], ["dm", "psst"]]);
    expect(spool()[0]).toMatchObject({ author_name: "Alice", team_id: TEAM, thread_ts: null });
    for (const s of [...SECRETS, "one-time-ticket"]) expect(l.out).not.toContain(s);

    l.proc.kill("SIGTERM");
    expect(await l.proc.exited).toBe(0);
    expect((await cli(["wake_pending", "--limit", "1"])).json.remaining).toBe(2);
    expect((await cli(["wake_ack", "--up-to-message-id", "1700000000.000003"])).json).toEqual({ acked: 2, remaining: 1 });

    // A restart keeps the dedupe ring
    const again = listen();
    await until(() => again.out.includes('"ready"'));
    fake.event(mention, "e8");
    await until(() => fake.acks.includes("e8"));
    expect(spool().length).toBe(3);
  });

  test("an event that can't be written is not acked", async () => {
    mkdirSync(`${ROOT}${dir}/spool.jsonl`); // appending to a directory fails
    const l = listen();
    await until(() => l.out.includes('"ready"'));
    fake.event(msg(RANDOM, BOB, "x", "1700000000.000001"), "bad");
    fake.event(msg(GENERAL, BOB, "ignored", "1700000000.000002"), "ok");
    await until(() => fake.acks.length > 0);
    expect(fake.acks).toEqual(["ok"]);
  });

  test("reconnects on refresh_requested and on a dropped socket", async () => {
    const l = listen();
    await until(() => fake.sockets.length === 1 && l.out.includes('"ready"'));
    fake.send({ type: "disconnect", reason: "warning" });
    fake.send({ type: "disconnect", reason: "refresh_requested" });
    await until(() => fake.sockets.length === 2);
    await until(() => l.out.split('"ready"').length === 3);
    fake.sockets[1]!.close(1011);
    await until(() => fake.sockets.length === 3);
    fake.event(msg(RANDOM, BOB, "after", "1700000000.000009"), "e1");
    await until(() => fake.acks.includes("e1"));
    expect(spool().length).toBe(1);
  });

  test("stops with exit 1 on a bad app token or when Socket Mode is off", async () => {
    expect(await listen({ SLACK_APP_TOKEN: "xapp-1-A0-bad" }).proc.exited).toBe(1);
    expect(await listen({ SLACK_APP_TOKEN: "" }).proc.exited).toBe(1);
    const l = listen();
    await until(() => l.out.includes('"ready"'));
    fake.send({ type: "disconnect", reason: "link_disabled" });
    expect(await l.proc.exited).toBe(1);
  });

  test("slackTrigger keeps other bots", () => {
    const e = { type: "message", channel: RANDOM, ts: "1.000001", subtype: "bot_message", bot_id: "B0ELSE", text: "x" };
    expect(slackTrigger(e, { team_id: TEAM, ...BOT }, new Set([RANDOM]))).toBe("watched_channel");
    expect(slackTrigger({ ...e, bot_id: BOT.bot_id }, { team_id: TEAM, ...BOT }, new Set([RANDOM]))).toBeNull();
  });
});
