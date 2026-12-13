#!/usr/bin/env bash
# Set up Qwen Code persistent mode for any model and verify it works.
#
#   ./setup-qwen-persistent.sh --base-url http://localhost:8000/v1 --model qwen3-coder
#
# Steps: ensure qwen installed -> merge ~/.qwen/settings.json -> smoke test
# -> verify the session persisted.
set -euo pipefail

BASE_URL="http://192.168.68.72:8890/v1"
MODEL="Qwen4-35B-A3B-Abliterated"
NAME="Local Qwen (persistent)"
WIRE_API="chat-completions"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url) BASE_URL="$2"; shift 2;;
    --model)    MODEL="$2"; shift 2;;
    --name)     NAME="$2"; shift 2;;
    --wire-api) WIRE_API="$2"; shift 2;;
    *) echo "unknown arg: $1" >&2; exit 1;;
  esac
done

# 1. Qwen Code installed?
if ! command -v qwen >/dev/null 2>&1; then
  echo ">> qwen not found. Installing @qwen-code/qwen-code globally..."
  npm install -g @qwen-code/qwen-code@latest
fi
echo ">> $(qwen --version 2>/dev/null | tail -1)"

# 2. Merge settings.json (node keeps JSON surgery exact)
QWEN_DIR="${HOME}/.qwen"
mkdir -p "$QWEN_DIR"
SETTINGS="$QWEN_DIR/settings.json"
node -e '
const fs = require("fs");
const [path, baseUrl, model, name, wireApi] = process.argv.slice(1);
let s = {};
try { s = JSON.parse(fs.readFileSync(path, "utf8")); } catch {}
s.model = s.model || {};
s.model.name = model;
s.modelProviders = s.modelProviders || {};
s.modelProviders.openai = s.modelProviders.openai || [];
const existing = s.modelProviders.openai;
if (!existing.some(r => r.id === model && r.baseUrl === baseUrl)) {
  existing.push({ id: model, name, baseUrl, wireApi, envKey: "QWEN_LOCAL_KEY" });
}
s.env = s.env || {};
s.env.QWEN_LOCAL_KEY = s.env.QWEN_LOCAL_KEY || "local-no-auth";
fs.writeFileSync(path, JSON.stringify(s, null, 2));
console.log(">> wrote " + path + " (route: " + model + " -> " + baseUrl + " [" + wireApi + "])");
' "$SETTINGS" "$BASE_URL" "$MODEL" "$NAME" "$WIRE_API"

# 3. Smoke test
echo ">> smoke test: qwen -p ..."
qwen -p "Reply with exactly: QWEN-SETUP-OK" 2>/dev/null | tail -1

# 4. Verify persistence
echo ">> verifying session persistence:"
qwen sessions list 2>/dev/null | tail -3

echo ""
echo "Done. Qwen persistent mode is live for '$MODEL'."
echo "  interactive:   qwen"
echo "  one-shot:      qwen -p \"task\""
echo "  list sessions: qwen sessions list"
echo "  reattach:      qwen attach --session <id>"
echo "  background:    qwen serve   (daemon; qwen daemon to control)"