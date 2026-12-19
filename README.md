# Qwen Persistent Mode — kit

Persistent-mode setup for **Qwen Code** (`@qwen-code/qwen-code`) with any model:
local Qwen on vLLM (e.g. a LAN GPU box), Ollama, DashScope, or any
OpenAI-compatible endpoint. Persistence is Qwen-native: every conversation is
saved as a session you can list, resume, attach to, or run headless via the
daemon — no vendor "persistent mode" feature required.

Tested with qwen-code 0.29.10.

## What persistence looks like in Qwen Code

- **Sessions auto-save** — each conversation is stored under `~/.qwen`;
  `qwen sessions list` shows id, start time, title, branch.
- **Resume / attach** — `qwen attach --session <id>` reattaches a terminal to a
  running daemon session; `qwen sessions` manages stored ones.
- **Headless / background** — `qwen serve` runs Qwen Code as a local HTTP
  daemon; `qwen daemon` inspects/controls it. Agents keep working after the
  terminal closes.
- **Runtime-agnostic** — sessions persist regardless of which provider/model
  served the turn, so switching models mid-project keeps history.

## Quick start

```powershell
# One-liner (no clone needed) — works with zero arguments; defaults target
# a local OpenAI-compatible server (e.g. vLLM / Ollama / LM Studio):
#   Windows (PowerShell):
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/MonsterLXW/qwen-persistent-mode/main/scripts/setup-qwen-persistent.ps1 -UseBasicParsing)))
#   Linux / macOS / WSL:
curl -fsSL https://raw.githubusercontent.com/MonsterLXW/qwen-persistent-mode/main/scripts/setup-qwen-persistent.sh | bash

# Or from a clone, with your own endpoint/model:
./scripts/setup-qwen-persistent.ps1 -BaseUrl http://localhost:8000/v1 -Model qwen3-coder
./scripts/setup-qwen-persistent.sh  --base-url http://localhost:8000/v1 --model qwen3-coder
```

Then:

```bash
qwen                      # interactive session (model from settings.json)
qwen -p "your task"       # one-shot, session still persists
qwen sessions list        # what's saved
qwen attach --session <id># reattach a terminal to a running session
qwen serve                # run as local HTTP daemon (background agents)
```

## Config shape (settings.json)

Qwen Code reads `~/.qwen/settings.json`. The essentials for persistent mode
with a custom endpoint:

```jsonc
{
  "model": { "name": "qwen3-coder" },
  "modelProviders": {
    "openai": [
      {
        "id": "qwen3-coder",
        "name": "Local Qwen (persistent)",
        "baseUrl": "http://localhost:8000/v1",       // any OpenAI-compatible /v1
        "wireApi": "chat-completions",               // or "responses"
        "envKey": "QWEN_LOCAL_KEY"                   // key read from this env var
      }
    ]
  },
  "env": { "QWEN_LOCAL_KEY": "local-no-auth" }       // local servers ignore auth
}
```

- `modelProviders` maps provider ids to `ModelConfig[]`; the `/model` picker
  switches between routes at runtime (hot-reloaded from the file watcher).
- Credentials come from `process.env[envKey]` (or the `env` block) — never
  stored in settings.
- Custom provider ids are allowed; map them with top-level `providerProtocol`.

## Provider recipes

| Backend | Route |
|---|---|
| Local vLLM / any OpenAI-compatible | `baseUrl: http://host:port/v1`, `wireApi: chat-completions` |
| Ollama | `baseUrl: http://localhost:11434/v1` (id e.g. `qwen3-coder`) |
| DashScope (Qwen cloud) | `baseUrl: https://dashscope.aliyuncs.com/compatible-mode/v1`, `envKey: DASHSCOPE_API_KEY` |
| Responses-API gateway | same route with `wireApi: responses` |

See `config/qwen-settings.example.json` for a multi-route example.

## Verifying persistence

```bash
qwen -p "Reply with exactly: QWEN-PERSIST-OK"   # creates a session
qwen sessions list                               # the session appears with id/title
qwen attach --session <id>                       # continue it later, any terminal
```

The setup scripts do exactly this and print the session id they created.

## Gotchas

- `providerProtocol` is read once at startup — restart after changing it.
- Duplicate routes (same id+baseUrl+wireApi) are skipped with a warning;
  first occurrence wins.
- Project-level `.qwen/settings.json` cannot redirect certain routes (e.g.
  Live Voice); user/system settings win.
- Node 24 works; Node 26 recommended for lower peak memory during shell
  safety checks.

## DOGE AI provider (workers.dev)

`scripts/doge-ai-adapter.js` is a zero-dependency OpenAI-wire shim in front of
the DOGE AI Workers API. It exposes the full doge-ai capability set:

| Adapter route          | Upstream            | Notes                                        |
|------------------------|---------------------|----------------------------------------------|
| `POST /v1/chat/completions` | `/api/chat`   | JSON + SSE; persona injection; sources stripped |
| `POST /v1/images/generations` | `/api/image` | `{prompt}` → `{data:[{url: data-url}]}`     |
| `POST /v1/images/edits`     | `/api/image/edit` | `{prompt, image}` (base64/data-url); upstream edit endpoint currently 502s (known bug) |
| `GET /v1/search?q=`         | `/api/search`  | returns `{results:[{title,url,…}]}` as-is    |
| `GET /v1/models`            | —               | catalog: auto/fast/thinking/gemini/groq/openrouter with descriptions |
| `GET /`                      | —             | capabilities manifest                        |

Baked-in behaviors (verified 2026-12-15):
- prepends a neutral-GLM persona system message (`DOGE_AI_SYSTEM` env overrides, `""` disables);
- flattens OpenAI content-parts arrays to plain text;
- generic model names default to `thinking` (`ADAPTER_DEFAULT_MODEL` env);
- sends `advanced:{search:false}` by default (client `advanced` merges over it);
- strips doge-ai's auto-appended `**Sources …**` footers from JSON and SSE replies.

```powershell
./scripts/run-doge-ai-adapter.ps1 -Daemon     # windowless on 127.0.0.1:8902
# ~/.qwen/settings.json: model.name "doge-ai", provider baseUrl http://127.0.0.1:8902/v1
qwen -p "hello"                                # session persists like any provider
```

Upstream chat is anonymous (no key). Env: `ADAPTER_PORT`, `DOGE_AI_BASE`,
`DOGE_AI_SYSTEM`, `ADAPTER_DEFAULT_MODEL`. Switch qwen's default back by
setting `model.name` to another provider id (e.g. `qwen3-coder`).

### Agentic mode (tools) — verified 2026-12-15

doge-ai has no native function calling, so the adapter emulates the OpenAI
tools protocol:

- `tools` / `tool_choice` are translated into a strict-JSON tool protocol
  injected into the system persona (`{"tool": "<name>", "arguments": {...}}`);
- replies are parsed back (strict JSON, fenced JSON, or first balanced `{…}`;
  bare schema objects attribute to the forced/single tool name) into proper
  `tool_calls` + `finish_reason:"tool_calls"` — works in JSON and SSE modes
  (SSE buffers the reply, then emits one decision delta);
- `role:"tool"` results are annotated as user messages (doge-ai doesn't know
  the tool role).
- **Provider failover:** quota-exhausted or 5xx routes automatically retry on
  backup providers (`<model>` → openrouter → groq → fast) so qwen sessions
  survive doge-ai quota walls instead of stalling on 502s.

Debug: run with `ADAPTER_DEBUG=1` to log request keys/tools/roles per call.
