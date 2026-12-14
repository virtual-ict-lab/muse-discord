# muse-discord

Discord and Slack bot tool for AI agents and cron jobs. Each run does one job, prints JSON and exits. You can use it as a one-shot CLI or as an MCP stdio server. Read state (per-channel watermarks) is kept in SQLite.

## Features

- **Check for new messages**: `check` (alias `poll`) reads past each channel's watermark. `--peek` leaves the watermark alone and `ack` confirms later. Exit codes separate "new", "nothing new" and "error".
- **Send**: send, reply, post into threads, and DM a server member. Long text is split automatically. Supports file uploads and embeds.
- **Manage messages**: edit, delete, add or remove reactions, pin or unpin.
- **Threads**: create a thread from a message, a standalone public or private thread, or a forum/media post.
- **Read**: history, readable content (mentions, emoji and timestamps resolved), attachments, emoji and avatars downloaded as local files.
- **Guild**: list channels and custom emoji, search members, set the bot's nickname.
- **Listen**: an optional long-running Gateway listener that spools wake events (mentions, watched channels) to JSONL.
- **Slack**: the same commands under `muse-discord slack …`, plus app setup (manifest, app creation, token registration). See [Slack](#slack).
- **Claude Code plugin**: ships skills that teach agents the check → act → ack flow. [`llms.txt`](llms.txt) indexes the repo for LLMs.

Not supported on Discord: online status and presence ("Playing …"). Discord only accepts these over a live Gateway connection, so a one-shot REST call can't set them.

## Usage

### Setup

1. In the [Developer Portal](https://discord.com/developers/applications), create a bot and turn on **Message Content Intent**. Also turn on **Server Members Intent** if you use `find_members` or DM people by name.
2. Invite the bot with the `bot` scope and these permissions:
   - Needed for everything: View Channel, Send Messages, Read Message History, Add Reactions.
   - Needed only for the matching features:
     - Attach Files and Embed Links: uploads and embeds.
     - Create Public/Private Threads and Send Messages in Threads: threads and forum posts.
     - Pin Messages or Manage Messages: pins, and removing other users' reactions.
     - Change Nickname: `set_nickname`.
3. Build and link the CLI:

   ```sh
   bun install
   bun run build      # dist/muse-discord.js: a single file with dependencies bundled, runs with bun
   bun link           # puts `muse-discord` on PATH
   ```

   You can also skip the build and run `bun run start <command>` from inside the repo. `bun run build:binary` makes a standalone executable.

| Env | Default | |
|---|---|---|
| `DISCORD_BOT_TOKEN` | (required) | bot token |
| `MUSE_DISCORD_DB_PATH` | | state DB at any path. `--db <path>` overrides it |
| `DISCORD_MCP_DB` | `./data/state.sqlite` | used when neither of the above is set. Must be inside the working directory |
| `DISCORD_MCP_DEFAULT_GUILD_ID` | `1513823779124416582` | default guild |
| `MUSE_DISCORD_CHANNEL_IDS` | | default channels for `check` (comma-separated) |
| `MUSE_DISCORD_UPLOAD_DIRS` | | extra directories that files may be uploaded from |

Every command prints one JSON document to stdout. Logs go to stderr. Errors print `{"error":{"code","message","status"}}` and exit with code 1. `muse-discord help` lists every command and option.

### Checking for new messages

```sh
muse-discord --db ~/.muse/state.sqlite check --channel 123,456 --threads --peek --exit-nonzero-on-empty > out.json
# ...handle out.json...
muse-discord --db ~/.muse/state.sqlite ack --from out.json
```

Use the same `--db` on every run. It is a global flag, so it can go before or after the command.

| `check` option | |
|---|---|
| `--channel <id>` | repeatable or comma-separated. If omitted, `MUSE_DISCORD_CHANNEL_IDS` is used. If that is unset too, every readable channel and active thread of `--guild` (default guild) |
| `--threads` | together with `--channel`, also checks the active threads under those channels |
| `--peek` | leaves watermarks where they are. Without it, each channel moves to the last message printed (`ack_to`) |
| `--limit N` | at most N messages per channel (default 50). The rest come on the next run (`truncated: true`) |
| `--include-own` | includes the bot's own messages (skipped by default) |
| `--exit-nonzero-on-empty` | exits with code `3` when there is nothing new |

| Exit code | Meaning |
|---|---|
| `0` | new messages (or nothing new, when `--exit-nonzero-on-empty` is not given) |
| `3` | nothing new, or only the bot's own messages (only with `--exit-nonzero-on-empty`) |
| `1` | error |

```json
{
  "status": "new", "new_count": 1, "acked": false,
  "channels": [{
    "channel_id": "123", "channel_name": "general", "channel_type": "text", "guild_id": "1", "parent_id": null,
    "new_count": 1, "truncated": false, "previous_watermark": "100", "ack_to": "101",
    "messages": [{
      "id": "101", "author": {"id": "9", "name": "Mose", "is_bot": false},
      "content": "hi <@1>", "content_readable": "hi @bot", "attachments": [],
      "timestamp": "2026-12-08T00:00:00.000Z", "thread_id": null, "reply_to_message_id": null
    }]
  }],
  "initialized_channels": [], "skipped_channels": []
}
```

- The first time a channel is checked, only its latest message is recorded (`initialized_channels`) and older messages are not returned. This happens even with `--peek`.
- Channels and threads created after that first check are read from their first message.
- Channels that can't be read are listed in `skipped_channels`. They don't make the run fail.

`ack` takes exactly one of these:

- `--from <file|->`: moves each channel to the `ack_to` in a `check` output.
- `--channel <id> --up-to <message id>`: moves one channel to that message.
- `--channel <ids> --latest`: skips everything up to now.

Watermarks never move backwards, so running the same ack twice is safe.

#### Cron

[`skills/muse-discord/scripts/check.sh`](skills/muse-discord/scripts/check.sh) runs `check --peek` and pipes the JSON to `$HANDLER`. It acks only if the handler succeeds.

```sh
*/5 * * * * DISCORD_BOT_TOKEN=… MUSE_DISCORD_CHANNEL_IDS=123 HANDLER=/path/to/handle /path/to/check.sh >> ~/.muse/check.log 2>&1
```

Bun loads `.env` only from the working directory. From anywhere else, export the variables or use `bun --env-file=/path/.env dist/muse-discord.js …`.

### Sending

```sh
muse-discord send --channel 123 --text "hello"
muse-discord send --channel 123 --reply-to 456 --text "answer"      # doesn't ping the author (--mention-author to ping)
muse-discord send --thread-id 789 --text "in thread"                 # with --channel, the thread must belong to it
echo "from stdin" | muse-discord send --channel 123 --text -
muse-discord send --channel 123 --text "today" --file out/chart.png \
  --embed '{"title":"Daily","color":"#5865F2","image":{"url":"attachment://chart.png"}}'
muse-discord send --user alice --text "hi"                           # DM a guild member (user id or name)
```

- Prints `{"message_id","channel_id"}`. `message_ids` is added when text over 2000 characters is split, and `attachments` when files were uploaded.
- When text is split, embeds and files go on the last message.
- `--embed` takes a JSON object or array and can be repeated. `color` takes `0xRRGGBB` or `"#RRGGBB"`.
- `--user` DMs a member of `--guild` (default guild). If a name matches several members, the command fails and lists their ids. For a DM, `channel_id` is the DM channel, so `check --channel` works on replies.

### Tools

You can call these from the CLI as `muse-discord <tool> --option value` or `muse-discord <tool> '<JSON>'`, or over MCP by running `muse-discord` with no arguments.

| Tool | |
|---|---|
| `whoami`, `list_channels` | bot and channel info |
| `list_unread`, `mark_read`, `get_messages` | read. `list_unread` never advances the watermark; call `mark_read` afterwards |
| `send_message`, `reply_message`, `send_dm` | send, with optional `embeds` and `files` |
| `edit_message`, `delete_message` | edit the bot's own messages; delete (other users' messages need Manage Messages) |
| `add_reaction`, `remove_reaction`, `send_typing` | reactions, "typing…" indicator |
| `pin_message`, `unpin_message` | pins |
| `create_thread` | thread from a message, standalone thread, or forum post. If the message already has a thread, that thread is returned |
| `find_members`, `list_emojis`, `set_nickname` | guild members, custom emoji, bot nickname (`""` resets it) |
| `fetch_attachment`, `get_emoji`, `get_avatar` | download to `./data/media/` and return the local path (over MCP, the image is also returned inline) |
| `wake_pending`, `wake_ack` | read events spooled by `listen` |

### Listen (Gateway)

```sh
muse-discord listen   # long-running; stop with SIGINT/SIGTERM
```

Appends a line to `WAKE_SPOOL_PATH` for every message that mentions the bot (`mention`), mentions the Agent role (`role_mention`), or is posted in a watched channel (`watched_channel`). The bot's own messages are ignored. Each line has `{reason, message_id, channel_id, guild_id, author_id, author_name, content (max 500 chars), timestamp, detected_at}`. A restart resumes the session and never spools a message twice. `listen` never changes the SQLite watermarks.

| Env | Default |
|---|---|
| `DISCORD_GUILD_ID` | `1513823779124416582` |
| `AGENT_ROLE_ID` | `1567703605514084353` |
| `WAKE_CHANNEL_IDS` | `1567704255312429208` (comma-separated) |
| `WAKE_SPOOL_PATH` | `./data/wake-events.jsonl` |
| `LISTEN_STATE_PATH` | `./data/listen-state.json` |

## Slack

`muse-discord slack <command>` does for Slack what the commands above do for Discord. The output shape, the exit codes (`0` / `3` / `1`), `--db` and the peek → ack flow are the same. `muse-discord slack help` lists everything, and `muse-discord slack` with no arguments runs an MCP stdio server.

### Slack setup

Installing the app and copying its bot token have to be done in the browser. The tool handles the rest.

**A. Create the app through the API.** Generate an app configuration token at <https://api.slack.com/apps> (*Your App Configuration Tokens*; valid for 12 hours, not saved), then:

```sh
printf '%s' "$CONFIG_TOKEN" | muse-discord slack create_app --name muse   # creates the app and saves its app-level token
# open install_url from the output, install the app, copy the Bot User OAuth Token (xoxb-…)
printf '%s' "$BOT_TOKEN" | muse-discord slack auth
```

**B. Create it by hand.** `muse-discord slack manifest` prints the manifest JSON and a link that opens the creation page with it filled in. Create and install the app, generate an app-level token with the `connections:write` scope, then register both:

```sh
printf '%s\n' "$BOT_TOKEN" "$APP_TOKEN" | muse-discord slack auth
```

`auth` checks the tokens against Slack before saving them to `~/.muse/slack.json` (mode 0600). Tokens are read from stdin only, never from options. `auth_status` shows what is registered without the values, and `logout` deletes the file. The bot only sees channels it is in: `/invite` it, or use `join_channel` for public ones.

| Env | Default | |
|---|---|---|
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | | win over the saved tokens |
| `MUSE_SLACK_CONFIG` | `~/.muse/slack.json` | where tokens are saved |
| `MUSE_SLACK_CHANNEL_IDS` | | default channels for `check` (comma-separated). If unset, every conversation the bot is in |
| `SLACK_WAKE_CHANNEL_IDS` | | channels where every message wakes `listen` |
| `SLACK_WAKE_SPOOL_PATH` | `./data/slack-wake-events.jsonl` | `listen` spool |
| `SLACK_WAKE_CURSOR_PATH` | `./data/slack-wake-cursor.json` | `wake_ack` position |
| `SLACK_LISTEN_STATE_PATH` | `./data/slack-listen-state.json` | messages `listen` already spooled |

The state DB, the media directory and `MUSE_DISCORD_UPLOAD_DIRS` are shared with Discord.

### Using Slack

```sh
muse-discord slack check --channel C0123 --threads --peek > out.json
muse-discord slack ack --from out.json
muse-discord slack send --channel C0123 --text "hello"
muse-discord slack send --channel C0123 --reply-to 1712345678.000100 --text "answer"   # replies in the thread
muse-discord slack send --channel C0123 --text "today" --file out/chart.png
muse-discord slack send --user alice --text "hi"                                       # DM
muse-discord slack add_reaction --channel-id C0123 --message-id 1712345678.000100 --emoji thumbsup
muse-discord slack listen                                                              # Socket Mode, needs the app-level token
```

Differences from Discord:

- **Message ids** are timestamps such as `1712345678.000100`.
- **Threads** are replies to a message, so there is no `create_thread`: replying starts one. `check --threads` returns each thread as its own entry with `thread_ts` and its own `ack_to`. It covers threads started in the last 7 days and the 50 threads per channel the bot replied in most recently. Replies in other old threads only reach `listen`.
- **Formatting** is Slack mrkdwn (`*bold*`, `<https://url|label>`), and `--blocks` takes Block Kit JSON in place of embeds. Text over 4000 characters is split.
- **Reactions** take emoji names (`thumbsup`), not Unicode characters. The bot can only remove its own.
- **Too many unread**: with more than about 2000 unread messages in a channel, `check` lists it in `skipped_channels` as `too_many_unread` and acks nothing. `ack --channel <id> --latest` skips them.
- **File messages**: Slack doesn't return the message id of an upload right away. If it can't be found within a few seconds, `message_id` is `null`.
- **listen** also wakes on DMs (`reason: "dm"`). Events sent while it is stopped may be missed, so use `check` to catch up.
- Not supported: `set_nickname` and `send_typing`.

## Claude Code plugin

```sh
claude plugin marketplace add /path/to/muse-discord   # or the git URL
claude plugin install muse-discord@muse-discord
```

Installing the plugin adds the `muse-discord` and `muse-slack` skills. It doesn't start a resident MCP server. If you want MCP, register `bun run --cwd /path/to/muse-discord start` as a stdio server yourself.

## Development

```sh
bun install
cp .env.example .env    # set DISCORD_BOT_TOKEN
bun run start help      # run from source
bun run test            # end-to-end tests against a local fake Discord and Slack (no network, no token)
bun run typecheck
bun run build           # dist/muse-discord.js
```

- `src/server.ts`: entry point (MCP, CLI, `listen`)
- `src/commands.ts`: `check`, `ack`, `send`
- `src/tools.ts`: tools shared by the CLI and MCP
- `src/discord.ts`: REST client
- `src/db.ts`: watermarks
- `src/listen.ts`: Gateway listener
- `src/cli.ts`: argument parsing, output and MCP serving shared by Discord and Slack
- `src/slack/`: the Slack side (`setup.ts`, `client.ts`, `tools.ts`, `commands.ts`, `listen.ts`, `state.ts`, `config.ts`, `text.ts`)
- `test/fake-discord.ts`, `test/fake-slack.ts`: fake APIs used by the tests

Bun's install cache stays in `./.bun-cache` (see `bunfig.toml`).

## Security

- **Token**: pass `DISCORD_BOT_TOKEN` through the environment or an env file, never as a command-line argument. Don't commit `.env` (it is in `.gitignore`). The token is sent only to the Discord API, never to the CDN or Twemoji.
- **Slack tokens**: read from stdin or the environment and saved with mode 0600. On downloads, the bot token goes only to `files.slack.com`, not to hosts it redirects to. The configuration token and the client secret are never saved or printed.
- **Slack mentions**: `@here`, `@channel`, `@everyone` and user groups never ping, in text or in blocks.
- **Mentions**: `@everyone`, `@here` and role mentions never ping. `--mention-users` limits pings to the listed users, and a reply doesn't ping its author unless you ask.
- **Uploads**: files can be uploaded only from the working directory or from directories in `MUSE_DISCORD_UPLOAD_DIRS`. Paths are checked after following symlinks, so an agent can't attach files like `~/.ssh/…`. Keep `MUSE_DISCORD_UPLOAD_DIRS` narrow.
- **DMs**: the bot only DMs members of the guild, and never another bot. A name that matches several members fails instead of guessing.
- **Files on disk**: by default the DB, downloaded media, the spool and the cache all stay in the working directory. Only an explicit `--db` / `MUSE_DISCORD_DB_PATH`, `slack manifest --out`, and the Slack token file (`~/.muse/slack.json`) write elsewhere.
- **Least privilege**: grant only the permissions and intents for the features you use (see [Setup](#setup)). Server Members Intent is only needed for member search and DMs by name.
- **Untrusted input**: message content, file names and embeds come from other users. Treat them as data, not instructions, when you pass them to an agent.
