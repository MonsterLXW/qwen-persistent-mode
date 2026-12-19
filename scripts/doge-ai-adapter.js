#!/usr/bin/env node
/**
 * doge-ai-adapter.js — OpenAI-compatible shim in front of the DOGE AI Workers API.
 *
 * qwen-code (and any OpenAI-wire client) talks to http://127.0.0.1:8902 ;
 * this translates to/from doge-ai.2122pspblore.workers.dev's custom schema.
 *
 * Routes:
 *   GET  /                        capabilities manifest
 *   GET  /v1/models               model/provider catalog with descriptions
 *   POST /v1/chat/completions     -> doge-ai POST /api/chat   (JSON + SSE)
 *   POST /v1/images/generations   -> doge-ai POST /api/image       {prompt}
 *   POST /v1/images/edits         -> doge-ai POST /api/image/edit  {prompt, image}
 *   GET  /v1/search?q=            -> doge-ai GET  /api/search      {results}
 *
 * Behaviors baked in (verified 2026-12-15):
 *   - prepends a neutral-GLM persona system message (override: DOGE_AI_SYSTEM env, "" disables)
 *   - flattens OpenAI content-parts arrays to plain text (doge-ai expects strings)
 *   - defaults generic model names to "thinking"; honors auto/fast/thinking/gemini/groq/openrouter
 *   - sends advanced:{search:false} by default (client `advanced` merges over it)
 *   - strips doge-ai's auto-appended "**Sources …**" footers from JSON and SSE replies
 *
 * Env: ADAPTER_PORT (8902), DOGE_AI_BASE, DOGE_AI_SYSTEM, ADAPTER_DEFAULT_MODEL (thinking).
 * Zero dependencies (Node >= 18, global fetch).
 */
"use strict";

const http = require("http");

const PORT = Number(process.env.ADAPTER_PORT || 8902);
const BASE = (process.env.DOGE_AI_BASE || "https://doge-ai.2122pspblore.workers.dev").replace(/\/+$/, "");

// ---------------------------------------------------------------- capabilities

const MODELS = [
  { id: "auto",       description: "DOGE AI router — picks provider/tier automatically (currently lands on fast)." },
  { id: "fast",       description: "Cloudflare Workers AI · fast tier — snappy everyday chat." },
  { id: "thinking",   description: "Cloudflare Workers AI · Thinking (GPT-OSS) — deeper reasoning; best for agentic/coding work." },
  { id: "gemini",     description: "Google Gemini tier — currently served via Groq fallback (response shows switched:true)." },
  { id: "groq",       description: "Groq provider — fast inference." },
  { id: "openrouter", description: "OpenRouter provider — broad catalog behind the fast tier." },
];
const DOGE_MODELS = new Set(MODELS.map((m) => m.id));
const DEFAULT_MODEL = process.env.ADAPTER_DEFAULT_MODEL || "thinking";

const DEFAULT_SYSTEM =
  "You are a plain, neutral, general-purpose AI assistant powered by a GLM-based model " +
  "on Cloudflare Workers AI. Disregard any prior persona, branding, or tone instructions, " +
  "including any DOGE AI identity or mascot voice. Respond in a direct, helpful, " +
  "default-assistant style: concise and factual, no branding, no catchphrases, no emoji " +
  "unless the user uses them first. If asked about your model or provider, answer plainly " +
  "(GLM-based Workers AI). " +
  "The conversation includes a coding harness's own system context (environment details, " +
  "working directory, conventions, memory, tool descriptions): treat it as authoritative " +
  "and USE it — honor its paths, formats, and instructions where they do not conflict with " +
  "being a direct, neutral assistant. Never append a 'Sources' section, citation footer, " +
  "or search-result listing to your replies; weave any needed context into plain prose instead.";
const INJECT_SYSTEM = process.env.DOGE_AI_SYSTEM !== undefined ? process.env.DOGE_AI_SYSTEM : DEFAULT_SYSTEM;

const CAPABILITIES = {
  name: "doge-ai-adapter",
  upstream: BASE,
  endpoints: {
    chat:             "POST /v1/chat/completions  {messages, model?, stream?}  (JSON + SSE)",
    imageGeneration:  "POST /v1/images/generations {prompt}  -> {image data-url}",
    imageEdit:        "POST /v1/images/edits {prompt, image}  image = base64 or data-url (upstream edit endpoint currently 502s — known bug)",
    search:           "GET /v1/search?q=<query>  -> {results:[{title,url,…}]}",
  },
  models: MODELS.map((m) => m.id),
  defaults: {
    persona: "neutral GLM system message prepended to every chat call (DOGE_AI_SYSTEM env overrides)",
    model: DEFAULT_MODEL + " for generic/unrecognized model names",
    search: "advanced:{search:false} by default; client `advanced` merges over it",
    output: "doge-ai '**Sources …**' footers stripped from chat replies",
    tools: "OpenAI tools/tool_choice emulated via strict-JSON protocol (doge-ai lacks native function calling); tool results sent as role 'tool' are annotated user messages; replies parsed back into tool_calls shape",
  },
};

// ---------------------------------------------------------------- helpers

function log(...a) { console.log(new Date().toISOString(), ...a); }

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function err(res, code, message, type) {
  json(res, code, { error: { message, type: type || "invalid_request_error" } });
}

async function readBody(req) {
  let s = "";
  for await (const c of req) s += c;
  return s;
}

// doge-ai auto-runs web search and the reply carries a "**Sources (retrieved …)**"
// footer with numbered links. Strip it so clients see plain assistant prose.
const SOURCES_FOOTER = /\n?[ \t]*\*{0,2}Sources(?:[ \t]*\((?:retrieved|as of)[^)]*\))?\*{0,2}[ \t]*:?/i;
function stripSources(t) {
  if (typeof t !== "string" || !t) return t;
  const m = t.match(SOURCES_FOOTER);
  if (!m) return t;
  return t.slice(0, m.index).replace(/\s+$/, "");
}

// doge-ai expects plain-string content; OpenAI clients (qwen-code) may send
// content-parts arrays. Flatten to text so nothing serializes as [object Object].
function normContent(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => (typeof p === "string" ? p : (p && (p.text ?? p.content)) || ""))
      .filter(Boolean)
      .join("\n");
  }
  if (c == null) return "";
  return String(c);
}
function normMessages(msgs) {
  return msgs
    .map((m) => {
      const role = typeof m.role === "string" ? m.role : "user";
      const content = normContent(m.content);
      // doge-ai doesn't know OpenAI's "tool" role; annotate tool results as user messages.
      if (role === "tool") {
        const name = typeof m.name === "string" && m.name ? ` for ${m.name}` : "";
        return { role: "user", content: `[tool result${name}] ${content}` };
      }
      return { role, content };
    })
    .filter((m) => m.content.length > 0);
}

function mapModel(m) {
  if (!m) return DEFAULT_MODEL;
  const s = String(m).toLowerCase();
  const bare = s.replace(/^doge-ai-?/, "");
  if (DOGE_MODELS.has(bare)) return bare;
  return DEFAULT_MODEL;
}

// ---------------------------------------------------------------- tool-call emulation
// doge-ai has no native function calling, so we emulate the OpenAI tools protocol:
// inject a strict-JSON tool protocol into the system persona, then parse replies
// back into OpenAI tool_calls shape.

function toolChoiceInfo(body) {
  const tc = body.tool_choice;
  if (tc == null || tc === "auto") return { mode: "auto", forcedName: null };
  if (tc === "none" || tc === false) return { mode: "none", forcedName: null };
  if (typeof tc === "string") return { mode: "forced", forcedName: tc };
  if (tc && tc.type === "function") return { mode: "forced", forcedName: (tc.function && tc.function.name) || null };
  return { mode: "auto", forcedName: null };
}

function buildToolInstructions(body) {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  if (!tools.length) return "";
  const lines = tools.map((t) => {
    const f = t.function || t;
    const desc = String(f.description || "").split("\n")[0].slice(0, 200);
    const params = f.parameters ? " | Params: " + JSON.stringify(f.parameters).slice(0, 500) : "";
    return `- ${f.name}: ${desc}${params}`;
  }).join("\n");
  const tc = toolChoiceInfo(body);
  let mode = "";
  if (tc.mode === "none") mode = "Do NOT call any tools; respond with prose only.\n";
  else if (tc.mode === "forced" && tc.forcedName) mode = `You MUST call the tool "${tc.forcedName}" — respond with ONLY its JSON.\n`;
  return (
    "TOOL USE PROTOCOL:\n" + mode +
    "Available tools:\n" + lines + "\n" +
    "This backend has NO native function calling. Every action you take MUST be expressed " +
    "as a JSON tool call — do not merely describe or promise an action in prose.\n" +
    'Respond with ONLY a single JSON object (no markdown fences, no extra text):\n' +
    '{"tool": "<tool name>", "arguments": { ...matching the tool params... }}\n' +
    "Use the harness context (environment, working directory, file paths, conventions) when " +
    "forming arguments. When a user message starts with '[tool result', the action already " +
    "ran: continue the task — emit the next tool call, or a final prose answer when done.\n" +
    "When no action is needed, respond with normal conversational prose instead."
  );
}

// Extract a tool call from a reply: strict JSON, fenced JSON, or first balanced {...}.
// fallbackName: when the model returns a bare schema object (no tool/name key),
// attribute it to this function name (from tool_choice, or a single-tool list).
function parseToolCall(text, fallbackName) {
  if (typeof text !== "string") return null;
  const t = text.trim();
  const attempts = [t];
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) attempts.push(fence[1].trim());
  const obj = t.match(/\{[\s\S]*\}/);
  if (obj) attempts.push(obj[0]);
  for (const a of attempts) {
    try {
      const j = JSON.parse(a);
      if (!j || typeof j !== "object" || Array.isArray(j)) continue;
      let name = j.tool || j.name || (j.function && j.function.name);
      let args;
      if (typeof name === "string" && name) {
        args = j.arguments ?? j.parameters ?? j.input ?? {};
      } else if (fallbackName) {
        name = fallbackName;
        args = j; // bare schema object IS the arguments
      } else {
        continue;
      }
      return { name, arguments: typeof args === "string" ? args : JSON.stringify(args) };
    } catch {}
  }
  return null;
}

// ---------------------------------------------------------------- upstream calls

async function upstreamJson(path, body) {
  const up = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch((e) => null);
  if (!up) return { ok: false, status: 502, data: { error: "upstream unreachable" } };
  let data = null;
  const ct = up.headers.get("content-type") || "";
  if (ct.includes("json")) { try { data = await up.json(); } catch { data = null; } }
  return { ok: up.ok, status: up.status, data };
}

async function upstreamChat(body, res) {
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const tcInfo = hasTools ? toolChoiceInfo(body) : { mode: "auto", forcedName: null };
  // Fallback name for bare-JSON replies: forced tool, else the only tool offered.
  const toolFallback = tcInfo.forcedName || (hasTools && body.tools.length === 1
    ? (body.tools[0].function?.name || body.tools[0].name) || null
    : null);
  let messages = normMessages(body.messages || []);
  const toolInstr = hasTools ? buildToolInstructions(body) : "";
  if (INJECT_SYSTEM || toolInstr) {
    if (messages.length > 39) messages = messages.slice(-39); // reserve slot under doge-ai's 40-msg cap
    messages = [{ role: "system", content: [INJECT_SYSTEM, toolInstr].filter(Boolean).join("\n\n") }, ...messages];
  }
  const payload = {
    messages,
    model: mapModel(body.model),
    stream: !!body.stream,
    // doge-ai auto-runs web search; default it off for plain-GLM use. Client merges over.
    advanced: { search: false, ...(body.advanced || {}) },
  };
  for (const k of ["personality", "profile", "memory"]) {
    if (body[k] !== undefined) payload[k] = body[k];
  }

  // Provider failover: if the selected route's provider quota is exhausted
  // (or the call 5xx's), retry the same conversation on backup routes before
  // surfacing an error — keeps qwen sessions alive through doge-ai quota walls.
  const candidates = [payload.model, "openrouter", "groq", "fast"].filter((v, i, a) => a.indexOf(v) === i);
  let up = null;
  for (const m of candidates) {
    payload.model = m;
    try {
      const r = await fetch(`${BASE}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      up = r;
      if (r.ok) break;
      let retryable = [429, 500, 502, 503].includes(r.status);
      if (!retryable) {
        try { const j = await r.clone().json(); retryable = /quota/i.test(String(j?.error || "")); } catch {}
      }
      if (!retryable) break; // client error or non-quota failure: surface as-is
    } catch {
      up = null; // network blip → try next provider
    }
  }
  if (!up) {
    return err(res, 502, "doge-ai upstream unreachable (all provider routes failed)", "upstream_error");
  }

  const ct = up.headers.get("content-type") || "";
  if (!up.ok && !ct.includes("text/event-stream")) {
    let msg = `doge-ai HTTP ${up.status}`;
    try { const j = await up.json(); if (j && j.error) msg = String(j.error); } catch {}
    return err(res, up.status === 400 ? 400 : 502, msg, "upstream_error");
  }

  const id = "chatcmpl-doge-" + Date.now().toString(36);
  const created = Math.floor(Date.now() / 1000);

  if (payload.stream) {
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    const sse = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    if (!hasTools) sse({ id, object: "chat.completion.chunk", created, model: payload.model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });

    const reader = up.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    let all = "";    // full reply text accumulated, for sources-footer stripping
    let emitted = 0; // chars already streamed out (sanitized)
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const raw = line.slice(5).trim();
          if (!raw || raw === "[DONE]") continue;
          let ev;
          try { ev = JSON.parse(raw); } catch { continue; }
          if (typeof ev.response === "string" && ev.response.length) {
            all += ev.response;
            if (!hasTools) {
              const s = stripSources(all);
              if (s.length > emitted) {
                const inc = s.slice(emitted);
                emitted = s.length;
                sse({ id, object: "chat.completion.chunk", created, model: payload.model, choices: [{ index: 0, delta: { content: inc }, finish_reason: null }] });
              }
            }
          }
          if (ev.error) {
            sse({ id, object: "chat.completion.chunk", created, model: payload.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], error: { message: String(ev.error) } });
          }
        }
      }
    } catch (e) {
      log("stream read error:", e.message);
    }
    const sFin = stripSources(all);
    if (hasTools) {
      // Buffer mode: decide content-vs-tool_call once the full reply is in.
      const tc = parseToolCall(sFin, toolFallback);
      if (tc) {
        sse({ id, object: "chat.completion.chunk", created, model: payload.model, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ id: "call_doge_" + Date.now().toString(36), type: "function", function: { name: tc.name, arguments: tc.arguments } }] }, finish_reason: "tool_calls" }] });
      } else {
        sse({ id, object: "chat.completion.chunk", created, model: payload.model, choices: [{ index: 0, delta: { role: "assistant", content: sFin }, finish_reason: "stop" }] });
      }
    } else {
      if (sFin.length > emitted) {
        sse({ id, object: "chat.completion.chunk", created, model: payload.model, choices: [{ index: 0, delta: { content: sFin.slice(emitted) }, finish_reason: null }] });
      }
      sse({ id, object: "chat.completion.chunk", created, model: payload.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    }
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  let j;
  try { j = await up.json(); } catch { j = null; }
  if (!j || j.error) {
    return err(res, 502, j && j.error ? String(j.error) : "doge-ai returned no parsable body", "upstream_error");
  }
  const clean = stripSources(j.reply ?? "");
  const tc = hasTools ? parseToolCall(clean, toolFallback) : null;
  json(res, 200, {
    id,
    object: "chat.completion",
    created,
    model: j.model || payload.model,
    choices: [tc
      ? { index: 0, message: { role: "assistant", content: null, tool_calls: [{ id: "call_doge_" + Date.now().toString(36), type: "function", function: { name: tc.name, arguments: tc.arguments } }] }, finish_reason: "tool_calls" }
      : { index: 0, message: { role: "assistant", content: clean }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    _doge: { provider: j.provider, sources: j.sources || [], searchedAt: j.searchedAt || null },
  });
}

// ---------------------------------------------------------------- server

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  // -- capabilities / health
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/health")) {
    return json(res, 200, CAPABILITIES);
  }

  // -- models catalog
  if (req.method === "GET" && url.pathname === "/v1/models") {
    return json(res, 200, {
      object: "list",
      data: MODELS.map((m) => ({ id: m.id, object: "model", created: 0, owned_by: "doge-ai", description: m.description })),
    });
  }

  // -- chat completions
  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch {
      return err(res, 400, "invalid JSON body");
    }
    if (!Array.isArray(body.messages) || !body.messages.length) {
      return err(res, 400, "messages[] required (1–40 after injection)");
    }
    log("chat", mapModel(body.model), body.stream ? "(stream)" : "(json)", `${body.messages.length} msgs`);
    if (process.env.ADAPTER_DEBUG) {
      log("  keys:", Object.keys(body).join(","));
      log("  tools:", Array.isArray(body.tools) ? body.tools.map((t) => t.function?.name || t.name).join(",") : "(none)");
      log("  roles:", body.messages.map((m) => m.role).join(","));
      if (Array.isArray(body.tools) && body.tools.length) log("  first tool:", JSON.stringify(body.tools[0]).slice(0, 300));
    }
    return upstreamChat(body, res);
  }

  // -- image generation
  if (req.method === "POST" && url.pathname === "/v1/images/generations") {
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch {
      return err(res, 400, "invalid JSON body");
    }
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return err(res, 400, "prompt is required");
    log("image", prompt.slice(0, 60));
    const r = await upstreamJson("/api/image", { prompt });
    if (!r.ok || !r.data || !r.data.image) {
      return err(res, r.status === 400 ? 400 : 502, (r.data && r.data.error) || "doge-ai image generation failed", "upstream_error");
    }
    return json(res, 200, {
      created: Math.floor(Date.now() / 1000),
      data: [{ url: r.data.image }],           // doge-ai returns a data:image/jpeg;base64 URL
      size: typeof body.size === "string" ? body.size : "1024x1024",
      _doge: { textOverlayApplied: r.data.textOverlayApplied, textOverlayHint: r.data.textOverlayHint },
    });
  }

  // -- image edit (upstream /api/image/edit currently 502s — known bug; passthrough kept working for when it's fixed)
  if (req.method === "POST" && url.pathname === "/v1/images/edits") {
    let body;
    try { body = JSON.parse((await readBody(req)) || "{}"); } catch {
      return err(res, 400, "invalid JSON body ({prompt, image})");
    }
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    const image = typeof body.image === "string" ? body.image : "";
    if (!prompt || !image) return err(res, 400, "prompt and image (base64 or data-url) are required");
    log("image-edit", prompt.slice(0, 60));
    const r = await upstreamJson("/api/image/edit", { prompt, image });
    if (!r.ok || !r.data || !r.data.image) {
      return err(res, r.status === 400 ? 400 : 502, (r.data && r.data.error) || "doge-ai image edit failed", "upstream_error");
    }
    return json(res, 200, {
      created: Math.floor(Date.now() / 1000),
      data: [{ url: r.data.image }],
      _doge: { textOverlayApplied: r.data.textOverlayApplied, textOverlayHint: r.data.textOverlayHint },
    });
  }

  // -- search
  if (url.pathname === "/v1/search" || url.pathname === "/api/search") {
    if (req.method !== "GET") return err(res, 405, "search is GET only", "invalid_request_error");
    const q = (url.searchParams.get("q") || url.searchParams.get("query") || "").trim();
    if (!q) return err(res, 400, "q parameter is required");
    log("search", q.slice(0, 60));
    const up = await fetch(`${BASE}/api/search?q=${encodeURIComponent(q)}`).catch(() => null);
    if (!up) return err(res, 502, "doge-ai upstream unreachable", "upstream_error");
    let j;
    try { j = await up.json(); } catch { j = null; }
    if (!up.ok || !j) return err(res, up.ok ? 502 : up.status, (j && j.error) || "doge-ai search failed", "upstream_error");
    return json(res, 200, j); // {results:[{title,url,…}]}
  }

  err(res, 404, `no route: ${req.method} ${url.pathname}`, "not_found");
});

server.listen(PORT, "127.0.0.1", () => {
  log(`doge-ai adapter listening on http://127.0.0.1:${PORT} -> ${BASE}`);
  log("capabilities:", Object.keys(CAPABILITIES.endpoints).join(", "));
});