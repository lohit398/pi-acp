# pi-acp

[ACP](https://agentclientprotocol.com/) (Agent Client Protocol) adapter for the
[pi coding agent](https://pi.dev). It lets any ACP client — **Buzz**
([block/buzz](https://github.com/block/buzz) `buzz-acp`), Zed, JetBrains, … —
drive pi over stdio.

```
buzz-acp (ACP client)
   │  JSON-RPC 2.0 / NDJSON over stdio
   ▼
pi-acp (this adapter)
   │  pi RPC (JSONL over stdio)
   ▼
pi --mode rpc   (one child process per ACP session, e.g. per Buzz channel)
   │  bash / read / edit tools
   ▼
buzz CLI, git, your codebase, ...
```

## How it maps

| ACP (client → agent)        | pi-acp behaviour                                                        |
| --------------------------- | ----------------------------------------------------------------------- |
| `initialize`                | echoes protocol version (supports up to 2), no auth methods             |
| `session/new`               | spawns `pi --mode rpc` with the session `cwd`; `systemPrompt` (or `_meta.systemPrompt.append`) is passed via `--append-system-prompt`; `mcpServers` are **ignored** (pi has no MCP by design — the Buzz CLI surface works through pi's bash tool + env vars). Result includes `models: {currentModelId, availableModels}` from pi's `get_state` + `get_available_models` (best-effort — a slow query never breaks session creation) |
| `session/prompt`            | pi `prompt` command; streams `session/update` notifications; returns `stopReason` (`end_turn` / `cancelled` / `max_tokens`) |
| `session/cancel`            | pi `abort`; in-flight prompt resolves with `cancelled`                  |
| `session/set_model`         | pi `set_model`; ACP `modelId` is encoded `provider/model-id` (pi's own pattern syntax) |
| `session/load`              | not supported (error)                                                    |

pi events → ACP updates:

| pi event                          | ACP `session/update`                    |
| --------------------------------- | --------------------------------------- |
| `message_update` `text_delta`     | `agent_message_chunk`                   |
| `message_update` `thinking_delta` | `agent_thought_chunk`                   |
| `message_update` `toolcall_end`   | `tool_call` (pending, title, kind, rawInput) |
| `tool_execution_start/update`     | `tool_call_update` (in_progress, content) |
| `tool_execution_end`              | `tool_call_update` (completed / failed, content) |

Long silent stretches (e.g. a quiet build) emit a `keepalive` update so
buzz-acp's idle timer (default 620 s) never fires mid-turn.

## Install

```bash
cd ~/.pi/agent/pi-acp   # or wherever you cloned it
npm link                # puts `pi-acp` on PATH
node test/smoke.js      # self-test (no relay needed; ~1-2 min)
```

Requirements: `pi` on PATH (`pi --version` works), Node >= 18.

## Connect to Buzz

Prerequisites: a Buzz relay running, a Nostr keypair for the agent, and the
agent registered as a relay member (see
[`crates/buzz-acp/README.md`](https://github.com/block/buzz/blob/main/crates/buzz-acp/README.md)
— `buzz-admin generate-key` + `buzz-admin add-member`).

```bash
export BUZZ_PRIVATE_KEY="nsec1..."          # the agent's Nostr key
export BUZZ_RELAY_URL="ws://localhost:3000"

export BUZZ_ACP_AGENT_COMMAND="pi-acp"
export BUZZ_ACP_AGENT_ARGS=""               # pi-acp takes no args (it also tolerates a stray "acp")

buzz-acp
```

That's it. buzz-acp will:

1. spawn `pi-acp`, send `initialize` + `session/new` per channel
   (the session prompt is Buzz's operator manual — how to use the `buzz` CLI);
2. forward @mentions/DMs as `session/prompt`;
3. pi does the work with its native tools and replies via `buzz messages send`.

The `buzz` binary and `BUZZ_RELAY_URL` / `BUZZ_PRIVATE_KEY` env vars must be
visible from the `pi-acp` process (buzz-acp sets them; they're inherited by pi
and its bash tool).

### Buzz notes

- **Identity**: one ACP agent = one Nostr identity. buzz-acp's `--agents N`
  runs N `pi-acp` processes sharing the key.
- **Context**: each Buzz channel gets its own `pi --mode rpc` process and its
  own pi session. `!rotate` in a channel = new ACP session = fresh pi process.
- **Crash recovery**: if a pi child dies, `pi-acp` exits non-zero and
  buzz-acp respawns it, replaying queued mentions (its documented recovery
  path).
- **Permissions**: there is no human approval gate — pi's tools run with the
  process's local permissions, exactly as buzz-acp auto-approves
  `session/request_permission`. Scope the agent by identity/workspace.

## Use with other ACP clients

`pi-acp` is a standard ACP agent over stdio. E.g. in Zed's `settings.json`:

```json
{
  "agent": {
    "pi": {
      "command": "pi-acp"
    }
  }
}
```

(Adjust to your client's ACP runtime config.)

## Logging (prompt capture)

Every system prompt the client sends via `session/new` (Buzz's operator
manual, etc.) is saved verbatim, and every inbound prompt text is traced:

```
~/.pi/agent/pi-acp/logs/
├── <sessionId>.system-prompt.md   # full buzz system prompt, per session
│                                   #   (header: session id, title, cwd, time, source field)
└── prompts.jsonl                  # {ts, sessionId, title, cwd, text} per prompt
```

Override the directory with `PI_ACP_LOG_DIR`. Runtime events (spawn, turns,
compaction, UI dialogs) go to stderr, which the desktop captures in the agent
log.

## Configuration (env vars)

| Variable                 | Default | Description                                              |
| ------------------------ | ------- | -------------------------------------------------------- |
| `PI_ACP_PI_COMMAND`      | `pi`    | pi binary to spawn                                        |
| `PI_ACP_PI_ARGS`         | —       | extra pi args, comma-separated (e.g. `--provider,x`)      |
| `PI_ACP_KEEPALIVE_SECONDS` | `30`   | idle keepalive interval during a turn; `0` disables       |
| `PI_ACP_UI_POLICY`       | `auto-approve` | answer pi extension UI dialogs (`select`/`confirm`/`input`/`editor`) by auto-approving; `cancel` declines them |
| `PI_ACP_NO_SESSION`      | —       | `1` = pass `--no-session` to pi (no session files)        |

pi model/provider defaults come from pi's own configuration
(`~/.pi/agent/settings.json` or `--provider`/`--model` via `PI_ACP_PI_ARGS`).

## Model discovery (Buzz desktop)

The desktop's runtime probe runs `buzz-acp models --json`, which reads the
`models` object from the `session/new` result and calls `session/set_model`
when you pick a model. pi-acp reports pi's configured catalog
(`provider/model-id` ids) and the current model, so the picker shows a
"Default model (…/…)" row plus every configured model.

Verify from a shell:

```bash
BUZZ_ACP_AGENT_COMMAND=pi-acp BUZZ_ACP_AGENT_ARGS="" buzz-acp models --json
```
- `mcpServers` from `session/new` are ignored — by pi design. If you need MCP
  tools, install a pi extension that adds MCP support.
- One pi process per session; a dead pi child takes the whole adapter down
  (intentional — simplest correct recovery with buzz-acp).

## Files

```
bin/pi-acp.js        entrypoint (tolerates legacy "acp" subcommand)
src/index.js         ACP server: wire protocol, dispatch, lifecycle
src/pi-session.js    one pi --mode rpc child + pi-event → ACP mapping
src/util.js          strict JSONL reader + logging
test/smoke.js        end-to-end self-test with a fake ACP client
```
