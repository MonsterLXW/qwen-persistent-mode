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
# Windows (PowerShell): writes/merges ~/.qwen/settings.json, smoke-tests,
# and verifies the session saved. Defaults point at a LAN vLLM box.
./scripts/setup-qwen-persistent.ps1 -BaseUrl http://192.168.68.72:8890/v1 -Model Qwen4-35B-A3B-Abliterated

# Linux / macOS / WSL:
./scripts/setup-qwen-persistent.sh --base-url http://localhost:8000/v1 --model qwen3-coder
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
  "model": { "name": "Qwen4-35B-A3B-Abliterated" },
  "modelProviders": {
    "openai": [
      {
        "id": "Qwen4-35B-A3B-Abliterated",
        "name": "Basalt local Qwen4 (persistent)",
        "baseUrl": "http://192.168.68.72:8890/v1",   // any OpenAI-compatible /v1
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