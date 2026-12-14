// First-time setup: app manifest, app creation, token registration. CLI only (never exposed over MCP).

import { writeFileSync } from "node:fs";
import { z } from "zod";
import type { CommandDef } from "../commands.ts";
import { ToolError } from "../discord.ts";
import { resolveAnyPath } from "../paths.ts";
import { SlackClient, SlackError } from "./client.ts";
import { configPath, deleteConfig, loadCredentials, readConfig, writeConfig, type SlackConfig } from "./config.ts";

export const BOT_SCOPES = [
  "app_mentions:read",
  "channels:history",
  "channels:join",
  "channels:read",
  "chat:write",
  "emoji:read",
  "files:read",
  "files:write",
  "groups:history",
  "groups:read",
  "im:history",
  "im:read",
  "im:write",
  "mpim:history",
  "mpim:read",
  "pins:write",
  "reactions:read",
  "reactions:write",
  "users:read",
];
const BOT_EVENTS = ["app_mention", "message.channels", "message.groups", "message.im", "message.mpim"];

export function buildManifest(name: string, description: string) {
  return {
    _metadata: { major_version: 2, minor_version: 1 },
    display_information: { name, description },
    features: {
      // People can only DM the bot when the Messages tab is on and writable
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: name, always_online: false },
    },
    oauth_config: { scopes: { bot: BOT_SCOPES } },
    settings: {
      event_subscriptions: { bot_events: BOT_EVENTS },
      interactivity: { is_enabled: false },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

const appName = z.string().min(1).max(35).optional().describe("App and bot name (default muse)");
const appDescription = z.string().min(1).max(140).optional().describe("Short description");
const DEFAULT_NAME = "muse";
const DEFAULT_DESCRIPTION = "Reads and posts messages for an AI agent";

const REGISTER_BOT = `Pipe the Bot User OAuth Token (xoxb-…) to: muse-discord slack auth`;

/** Secrets come from stdin only, so they never show up in the process list. */
async function readSecrets(what: string): Promise<string[]> {
  if (process.stdin.isTTY) console.error(`Paste ${what}, then press Enter and Ctrl-D:`);
  return (await Bun.stdin.text()).split(/\s+/).filter(Boolean);
}

/** App id embedded in an app-level token (xapp-1-A0123-…). */
const appIdOf = (appToken?: string) => appToken?.match(/^xapp-\d+-(A[A-Z0-9]+)-/)?.[1];

const missingScopes = (granted: string[] | null) => (granted ? BOT_SCOPES.filter((s) => !granted.includes(s)) : []);

export function createSetupCommands(): Record<string, CommandDef> {
  const manifest: CommandDef = {
    description: "Print the Slack app manifest (JSON), a link that opens the app creation page with it filled in, and the next steps.",
    inputSchema: { name: appName, description: appDescription, out: z.string().min(1).optional().describe("Also write the manifest JSON to this file") },
    run: async (a: { name?: string; description?: string; out?: string }) => {
      const m = buildManifest(a.name ?? DEFAULT_NAME, a.description ?? DEFAULT_DESCRIPTION);
      const out = a.out ? resolveAnyPath(a.out) : undefined;
      if (out) writeFileSync(out, JSON.stringify(m, null, 2) + "\n");
      return {
        data: {
          manifest: m,
          create_url: `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(m))}`,
          ...(out ? { written_to: out } : {}),
          next_steps: [
            "Open create_url, pick the workspace and create the app",
            "Basic Information > App-Level Tokens: generate a token with the connections:write scope (xapp-…)",
            "Install App: install to the workspace and copy the Bot User OAuth Token (xoxb-…)",
            "Pipe both tokens, one per line, to: muse-discord slack auth",
          ],
        },
        exitCode: 0,
      };
    },
  };

  const create_app: CommandDef = {
    description:
      "Create the Slack app through the API and save its app-level token. Reads an app configuration token (xoxe.xoxp-…, generated at " +
      "https://api.slack.com/apps under Your App Configuration Tokens) from stdin or SLACK_CONFIG_TOKEN; it is not saved. " +
      "Afterwards the app still has to be installed in the browser and its bot token registered with auth.",
    inputSchema: {
      name: appName,
      description: appDescription,
      force: z.boolean().optional().describe("Replace tokens that are already registered"),
    },
    run: async (a: { name?: string; description?: string; force?: boolean }) => {
      const current = a.force ? {} : readConfig();
      if (current.bot_token || current.app_token) {
        throw new ToolError("INVALID_ARGUMENT", `Slack tokens are already registered in ${configPath()}; pass --force to replace them with a new app`);
      }
      const env = process.env.SLACK_CONFIG_TOKEN?.trim();
      const secrets = env ? [env] : await readSecrets("the app configuration token");
      if (secrets.length !== 1) throw new ToolError("INVALID_ARGUMENT", "give exactly one app configuration token on stdin");
      if (!secrets[0]!.startsWith("xoxe.xoxp-")) {
        throw new ToolError("INVALID_ARGUMENT", "not an app configuration access token (it starts with xoxe.xoxp-; the refresh token xoxe-… does not work)");
      }
      const client = new SlackClient(secrets[0]);
      const json = JSON.stringify(buildManifest(a.name ?? DEFAULT_NAME, a.description ?? DEFAULT_DESCRIPTION));
      await client.call("apps.manifest.validate", { manifest: json });
      const r = await client.call<{ app_id: string; app_token?: string | { token?: string } }>("apps.manifest.create", { manifest: json, generate_app_token: true });
      const appToken = typeof r.app_token === "string" ? r.app_token : r.app_token?.token;
      // The response also holds client_secret etc.: never print or store those
      const saved = writeConfig({ app_id: r.app_id, ...(appToken ? { app_token: appToken } : {}) });
      const page = `https://api.slack.com/apps/${r.app_id}`;
      return {
        data: {
          app_id: r.app_id,
          app_token: appToken ? "saved" : "missing",
          saved_to: saved,
          install_url: `${page}/install-on-team`,
          settings_url: page,
          next_steps: [
            "Open install_url (or settings_url > Install App) and install the app to the workspace",
            ...(appToken ? [] : ["Basic Information > App-Level Tokens: generate a token with the connections:write scope (xapp-…) and pipe it to auth as well"]),
            REGISTER_BOT,
          ],
        },
        exitCode: 0,
      };
    },
  };

  const auth: CommandDef = {
    description:
      "Register tokens: reads the bot token (xoxb-…) and/or app-level token (xapp-…) from stdin, separated by whitespace, checks them against Slack " +
      "and saves them. A token that is not given keeps its saved value. Tokens are not accepted as options.",
    inputSchema: {},
    run: async () => {
      const given: { bot?: string; app?: string } = {};
      for (const t of await readSecrets("the bot token (xoxb-…) and/or app-level token (xapp-…)")) {
        const kind = t.startsWith("xoxb-") ? "bot" : t.startsWith("xapp-") ? "app" : null;
        // Never echo the value: it may be a secret of another kind
        if (!kind) {
          const hint = t.startsWith("xoxe") ? "a configuration or rotating token (turn token rotation off)" : t.startsWith("xoxp-") ? "a user token" : "an unknown value";
          throw new ToolError("INVALID_ARGUMENT", `expected xoxb-… or xapp-… on stdin, got ${hint}`);
        }
        if (given[kind]) throw new ToolError("INVALID_ARGUMENT", `got more than one ${kind} token`);
        given[kind] = t;
      }
      if (!given.bot && !given.app) throw new ToolError("INVALID_ARGUMENT", "no token on stdin; pipe xoxb-… and/or xapp-…");

      const next: SlackConfig = { ...readConfig() };
      const warnings: string[] = [];
      let missing: string[] = [];
      if (given.bot) {
        const client = new SlackClient(given.bot);
        const me = await client.authTest();
        missing = missingScopes(client.scopes);
        const appId = me.bot_id
          ? await client.botAppId(me.bot_id).catch((e) => {
              if (e instanceof SlackError) return undefined; // needs users:read; only used for the mismatch check
              throw e;
            })
          : undefined;
        Object.assign(next, { bot_token: given.bot, team_id: me.team_id, team: me.team, user_id: me.user_id, bot_id: me.bot_id, username: me.user, app_id: appId ?? next.app_id });
        if (!appId) warnings.push("could not read the bot's app id, so the two tokens were not compared");
        if (missing.length) warnings.push("the bot token lacks some scopes: update the app's scopes and reinstall it");
      }
      if (given.app) {
        await new SlackClient(given.app).openConnection();
        next.app_token = given.app;
        if (!next.bot_token) next.app_id = appIdOf(given.app) ?? next.app_id;
      }
      const appTokenApp = appIdOf(next.app_token);
      if (next.bot_token && next.app_id && appTokenApp && appTokenApp !== next.app_id) {
        throw new ToolError(
          "INVALID_ARGUMENT",
          `the app token belongs to app ${appTokenApp} but the bot token belongs to ${next.app_id}; nothing was saved (give both tokens of the same app)`,
        );
      }
      const saved = writeConfig(next);
      return {
        data: {
          saved_to: saved,
          bot_token: next.bot_token ? (given.bot ? "saved" : "unchanged") : "missing",
          app_token: next.app_token ? (given.app ? "saved" : "unchanged") : "missing",
          app_id: next.app_id ?? null,
          team_id: next.team_id ?? null,
          team: next.team ?? null,
          user_id: next.user_id ?? null,
          username: next.username ?? null,
          ...(missing.length ? { missing_scopes: missing } : {}),
          ...(warnings.length ? { warnings } : {}),
          next_steps: next.bot_token
            ? ["Invite the bot to a channel (/invite @bot), or call join_channel for a public one", ...(next.app_token ? [] : ["listen also needs the app-level token (xapp-…)"])]
            : [REGISTER_BOT],
        },
        exitCode: 0,
      };
    },
  };

  const auth_status: CommandDef = {
    description: "Show which Slack tokens are registered (never their values) and whether the bot token works.",
    inputSchema: {},
    run: async () => {
      const c = loadCredentials();
      let bot: object = { configured: false };
      if (c.botToken) {
        const client = new SlackClient(c.botToken);
        try {
          const me = await client.authTest();
          const missing = missingScopes(client.scopes);
          bot = {
            configured: true,
            source: c.botSource,
            valid: true,
            team_id: me.team_id,
            team: me.team ?? null,
            user_id: me.user_id,
            username: me.user ?? null,
            ...(missing.length ? { missing_scopes: missing } : {}),
          };
        } catch (e) {
          if (!(e instanceof ToolError) || e.code !== "UNAUTHORIZED") throw e;
          bot = { configured: true, source: c.botSource, valid: false, error: e.message };
        }
      }
      return { data: { config_path: configPath(), bot_token: bot, app_token: { configured: !!c.appToken, source: c.appSource } }, exitCode: 0 };
    },
  };

  const logout: CommandDef = {
    description: "Delete the saved Slack tokens from this machine (does not revoke them or uninstall the app).",
    inputSchema: {},
    run: async () => {
      const env = ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"].filter((k) => process.env[k]?.trim());
      return { data: { deleted: deleteConfig(), config_path: configPath(), ...(env.length ? { still_set_in_env: env } : {}) }, exitCode: 0 };
    },
  };

  return { manifest, create_app, auth, auth_status, logout };
}
