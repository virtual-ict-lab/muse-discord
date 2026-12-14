#!/usr/bin/env bun
// Entry point.
//   bun run start                  -> MCP server over stdio (stdout = JSON-RPC only)
//   bun run start <tool> [args]    -> run one tool, print JSON to stdout, exit
//   bun run start listen           -> stay on the Gateway, append triggers to a JSONL spool
//   bun run start check|ack|send   -> one-shot commands for cron / scripts (see commands.ts)
//   bun run start slack [...]      -> the same for Slack (see slack/main.ts)
//   --db <path> (anywhere in argv) -> state DB at any path (also MUSE_DISCORD_DB_PATH)
// Logs always go to stderr.

import { resolveDbPath, runCli, serveMcp, takeDbFlag } from "./cli.ts";
import { createCommands } from "./commands.ts";
import { StateDB } from "./db.ts";
import { DiscordClient } from "./discord.ts";
import { createRuntime } from "./tools.ts";

// Keep stdout clean: route console.log / info to stderr
console.log = console.error;
console.info = console.error;

const TOKEN = process.env.DISCORD_BOT_TOKEN?.trim() || undefined;
const DEFAULT_GUILD_ID = process.env.DISCORD_MCP_DEFAULT_GUILD_ID?.trim() || "1513823779124416582";

const { argv, db: dbFlag } = takeDbFlag(process.argv.slice(2));

if (argv[0] === "slack") {
  const { runSlack } = await import("./slack/main.ts");
  await runSlack(argv.slice(1), dbFlag);
} else {
  // listen is CLI-only and must not open the SQLite DB (watermarks stay untouched)
  if (argv[0] === "listen") {
    const { runListen } = await import("./listen.ts");
    await runListen();
  }

  const db = new StateDB(resolveDbPath(dbFlag));
  const discord = new DiscordClient(TOKEN);
  const runtime = createRuntime({ db, discord, defaultGuildId: DEFAULT_GUILD_ID });
  const tools = runtime.tools;
  const close = () => db.close();

  if (argv.length > 0) {
    await runCli({
      argv,
      header: [
        "Usage: muse-discord [--db <path>] <command|tool> [--option value ...] | [JSON]",
        "       muse-discord             (MCP stdio server)",
        "       muse-discord listen      (Gateway listener -> wake spool)",
        "       muse-discord slack help  (the same for Slack)",
      ],
      tools,
      commands: createCommands({ db, discord, defaultGuildId: DEFAULT_GUILD_ID, runtime }),
      close,
    });
  }

  await serveMcp({
    name: "muse-discord",
    version: "0.3.0",
    tools,
    close,
    banner: `[muse-discord] MCP server started (default guild ${DEFAULT_GUILD_ID}, token ${TOKEN ? "set" : "MISSING"})`,
  });
}
