// Slack credentials: environment variables first, then a 0600 file (~/.muse/slack.json).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ToolError } from "../discord.ts";
import { resolveAnyPath } from "../paths.ts";

export interface SlackConfig {
  bot_token?: string;
  app_token?: string;
  app_id?: string;
  team_id?: string;
  team?: string;
  user_id?: string;
  bot_id?: string;
  username?: string;
  updated_at?: string;
}

export function configPath(): string {
  return resolveAnyPath(process.env.MUSE_SLACK_CONFIG?.trim() || "~/.muse/slack.json");
}

export function readConfig(): SlackConfig {
  const p = configPath();
  if (!existsSync(p)) return {};
  try {
    const v = JSON.parse(readFileSync(p, "utf8"));
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    // fall through: never include the file's content in the error
  }
  throw new ToolError("INVALID_ARGUMENT", `${p} is not a valid credentials file (run \`slack logout\` and register again)`);
}

/** Atomic write; the file is 0600 from the moment it exists. */
export function writeConfig(cfg: SlackConfig): string {
  const p = configPath();
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, JSON.stringify({ ...cfg, updated_at: new Date().toISOString() }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, p);
  return p;
}

export function deleteConfig(): boolean {
  const p = configPath();
  const existed = existsSync(p);
  rmSync(p, { force: true });
  return existed;
}

export type Source = "env" | "file" | null;

export interface Credentials {
  botToken?: string;
  appToken?: string;
  botSource: Source;
  appSource: Source;
  /** Identity saved with the bot token; only valid when that same token is in use */
  identity?: { team_id: string; user_id: string; bot_id?: string; username?: string };
}

export function loadCredentials(): Credentials {
  const envBot = process.env.SLACK_BOT_TOKEN?.trim() || undefined;
  const envApp = process.env.SLACK_APP_TOKEN?.trim() || undefined;
  const file = envBot && envApp ? {} : readConfig();
  const botToken = envBot ?? file.bot_token;
  const appToken = envApp ?? file.app_token;
  return {
    botToken,
    appToken,
    botSource: envBot ? "env" : botToken ? "file" : null,
    appSource: envApp ? "env" : appToken ? "file" : null,
    ...(!envBot && botToken && file.team_id && file.user_id
      ? { identity: { team_id: file.team_id, user_id: file.user_id, bot_id: file.bot_id, username: file.username } }
      : {}),
  };
}
