// `muse-discord slack …`: the Slack side of the CLI and MCP server.

import { resolveDbPath, runCli, serveMcp, toError } from "../cli.ts";
import { SlackClient } from "./client.ts";
import { createSlackCommands } from "./commands.ts";
import { loadCredentials } from "./config.ts";
import { createSetupCommands } from "./setup.ts";
import { SlackState } from "./state.ts";
import { createSlackRuntime } from "./tools.ts";

const HEADER = [
  "Usage: muse-discord [--db <path>] slack <command|tool> [--option value ...] | [JSON]",
  "       muse-discord slack             (MCP stdio server)",
  "       muse-discord slack listen      (Socket Mode listener -> wake spool)",
  "",
  "First-time setup: manifest or create_app, install the app in the browser, then auth.",
];

export async function runSlack(argv: string[], dbFlag?: string): Promise<void> {
  if (argv[0] === "listen") {
    const { runSlackListen } = await import("./listen.ts");
    await runSlackListen();
  }

  // Setup needs neither the state DB nor valid credentials (logout must work on a broken file)
  const setup = createSetupCommands();
  if (argv[0] && setup[argv[0]]) await runCli({ argv, header: HEADER, tools: {}, commands: setup, close: () => {} });

  let creds: ReturnType<typeof loadCredentials>;
  try {
    creds = loadCredentials();
  } catch (e) {
    process.stdout.write(JSON.stringify(toError(e).toJSON()) + "\n");
    process.exit(1);
  }
  const db = new SlackState(resolveDbPath(dbFlag));
  const slack = new SlackClient(creds.botToken);
  const runtime = createSlackRuntime({ db, slack, identity: creds.identity });
  const close = () => db.close();

  if (argv.length > 0) {
    await runCli({ argv, header: HEADER, tools: runtime.tools, commands: { ...setup, ...createSlackCommands({ db, runtime }) }, close });
  }
  await serveMcp({
    name: "muse-slack",
    version: "0.3.0",
    tools: runtime.tools,
    close,
    banner: `[muse-slack] MCP server started (token ${creds.botToken ? "set" : "MISSING"})`,
  });
}
