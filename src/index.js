// pi-acp — ACP (Agent Client Protocol) adapter for the pi coding agent.
//
// Protocol layout:
//   buzz-acp (ACP client) ── JSON-RPC 2.0 / NDJSON on stdio ──► pi-acp (this process, ACP agent)
//   pi-acp ── pi RPC (JSONL on stdio) ──► `pi --mode rpc` child (one per ACP session)
//
// The agent talks to Buzz (or whatever the client is connected to) through the
// `buzz` CLI in its working environment — pi has no MCP by design, and buzz-acp
// ships the Buzz operator manual as the session system prompt.
import process from "node:process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJsonlReader, log } from "./util.js";
import { PiSession } from "./pi-session.js";

const require = createRequire(import.meta.url);
const VERSION = require("../package.json").version;

// --- prompt/system-prompt logging -------------------------------------------
// Every system prompt buzz sends (session/new) is saved verbatim, and every
// inbound prompt text is appended to prompts.jsonl. Override dir with
// PI_ACP_LOG_DIR.
const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOG_DIR = process.env.PI_ACP_LOG_DIR || path.join(PROJECT_DIR, "logs");

function ensureLogDir() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

function saveSystemPrompt(session, systemPrompt, meta) {
  if (!systemPrompt) return;
  try {
    ensureLogDir();
    const file = path.join(LOG_DIR, `${session.id}.system-prompt.md`);
    const header =
      `<!-- pi-acp system prompt capture -->\n` +
      `<!-- session: ${session.id} title: ${session.title ?? "?"} cwd: ${session.cwd} at: ${new Date().toISOString()} -->\n` +
      (meta ? `<!-- ${JSON.stringify(meta)} -->\n` : "");
    fs.writeFileSync(file, header + "\n" + systemPrompt + "\n", "utf8");
    log(`session ${session.shortId}: system prompt (${systemPrompt.length} chars) → ${file}`);
  } catch (err) {
    log(`session ${session.shortId}: failed to save system prompt: ${err.message}`);
  }
}

function logPrompt(session, text) {
  try {
    ensureLogDir();
    const entry = JSON.stringify({
      ts: new Date().toISOString(),
      sessionId: session.id,
      title: session.title ?? null,
      cwd: session.cwd,
      text,
    });
    fs.appendFile(path.join(LOG_DIR, "prompts.jsonl"), entry + "\n", (err) => {
      if (err) log("failed to append prompts.jsonl:", err.message);
    });
  } catch (err) {
    log("failed to log prompt:", err.message);
  }
}

// --- configuration ---------------------------------------------------------

const config = {
  piCommand: process.env.PI_ACP_PI_COMMAND || "pi",
  piArgs: (process.env.PI_ACP_PI_ARGS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  keepaliveSeconds: parseInt(process.env.PI_ACP_KEEPALIVE_SECONDS ?? "30", 10) || 0,
  uiPolicy: process.env.PI_ACP_UI_POLICY === "cancel" ? "cancel" : "auto-approve",
  noSession: process.env.PI_ACP_NO_SESSION === "1",
};

/** ACP protocol version this adapter speaks. We echo the client's requested
 *  version when it is >= 1 (buzz-acp currently negotiates 2). */
const ACP_VERSION_MAX = 2;

// --- state -------------------------------------------------------------------

const sessions = new Map(); // sessionId -> PiSession
let shuttingDown = false;

// --- ACP wire helpers ----------------------------------------------------------

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}
function sendResult(id, result) {
  if (id === undefined) return;
  send({ jsonrpc: "2.0", id, result: result ?? {} });
}
function sendError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}
function sendUpdate(sessionId, update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

// --- method handlers -----------------------------------------------------------

function handleInitialize(id, params) {
  const requested = Number(params?.protocolVersion);
  const version = Number.isInteger(requested) && requested >= 1 ? Math.min(requested, ACP_VERSION_MAX) : 1;
  sendResult(id, {
    protocolVersion: version,
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: {
        image: true,
        audio: false,
        embeddedContext: true,
      },
    },
    authMethods: [],
    agentInfo: { name: "pi-acp", version: VERSION },
  });
}

async function handleSessionNew(id, params) {
  const cwd =
    typeof params?.cwd === "string" && params.cwd.length > 0
      ? params.cwd
      : process.cwd();
  const meta = params?._meta ?? {};
  let systemPrompt = null;
  if (typeof params?.systemPrompt === "string") {
    systemPrompt = params.systemPrompt;
  } else if (typeof meta.systemPrompt?.append === "string") {
    systemPrompt = meta.systemPrompt.append;
  }
  const title = typeof meta.sessionTitle === "string" ? meta.sessionTitle : undefined;

  const mcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : [];
  if (mcpServers.length > 0) {
    log(
      `session/new: ignoring ${mcpServers.length} MCP server(s) ` +
        `[${mcpServers.map((m) => m?.name).join(", ")}] — pi has no MCP support; ` +
        `the system prompt's CLI tools cover this surface`,
    );
  }

  const session = new PiSession({
    id: randomUUID(),
    cwd,
    appendSystemPrompt: systemPrompt,
    title,
    config,
  });
  // Capture the full system prompt buzz sends (operator manual, etc.).
  saveSystemPrompt(
    session,
    systemPrompt,
    {
      source: typeof params?.systemPrompt === "string" ? "systemPrompt" : "_meta.systemPrompt.append",
      mcpServers: mcpServers.map((m) => m?.name).filter(Boolean),
    },
  );
  session.onUpdate = (update) => sendUpdate(session.id, update);
  session.onChildExit = (code, signal) => {
    // A dead body is a dead agent for buzz-acp: exit so the harness respawns
    // us and replays the channel queue (its documented recovery path).
    if (!shuttingDown) {
      die(`pi child for session ${session.shortId} exited unexpectedly (code=${code} signal=${signal})`, 1);
    }
  };

  sessions.set(session.id, session);
  try {
    session.spawn();
  } catch (err) {
    sessions.delete(session.id);
    sendError(id, -32000, `failed to start pi session: ${err.message}`);
    return;
  }

  const result = { sessionId: session.id };
  // Report pi's model catalog so ACP clients (Buzz desktop's runtime probe,
  // model pickers) can list and switch models. Best-effort: a slow/failed
  // query must not break session creation.
  try {
    const models = await session.getModelState();
    if (models.availableModels.length > 0 || models.currentModelId) {
      result.models = models;
      log(`session ${session.shortId}: models — current=${models.currentModelId ?? "?"}, available=${models.availableModels.length}`);
    }
  } catch (err) {
    log(`session ${session.shortId}: model discovery failed (continuing without models): ${err.message}`);
  }
  sendResult(id, result);
}

function extractPromptContent(content) {
  const parts = [];
  const images = [];
  if (typeof content === "string") return { text: content, images: [] };
  for (const block of Array.isArray(content) ? content : []) {
    switch (block?.type) {
      case "text":
        if (typeof block.text === "string") parts.push(block.text);
        break;
      case "image":
        if (typeof block.data === "string") {
          images.push({ type: "image", data: block.data, mimeType: block.mimeType ?? "image/png" });
        } else if (block.uri) {
          parts.push(`[image: ${block.uri}]`);
        }
        break;
      case "audio":
        parts.push("[audio attachment omitted]");
        break;
      case "resource":
        if (typeof block.resource?.text === "string") parts.push(block.resource.text);
        else if (block.resource?.uri) parts.push(`[resource: ${block.resource.uri}]`);
        break;
      case "resource_link":
        if (block.uri) parts.push(`[link: ${block.uri}]`);
        break;
      default:
        break;
    }
  }
  return { text: parts.join("\n"), images };
}

async function handleSessionPrompt(id, params) {
  const session = sessions.get(params?.sessionId);
  if (!session) {
    sendError(id, -32602, `unknown session: ${params?.sessionId}`);
    return;
  }
  // ACP v1 uses `content`; buzz-acp (protocol v2) sends `prompt`.
  // Accept both, plus a bare string.
  const { text, images } = extractPromptContent(params?.prompt ?? params?.content);
  if (text.trim().length === 0 && images.length === 0) {
    sendError(id, -32602, "empty prompt content");
    return;
  }
  log(`prompt → session ${session.shortId}${session.title ? ` (${session.title})` : ""}: ${text.length} chars, ${images.length} image(s)`);
  logPrompt(session, text);
  try {
    const { stopReason } = await session.prompt({ text, images });
    sendResult(id, { stopReason });
  } catch (err) {
    sendError(id, -32000, err.message ?? String(err));
  }
}

async function handleSessionSetModel(id, params) {
  const session = sessions.get(params?.sessionId);
  if (!session) {
    sendError(id, -32602, `unknown session: ${params?.sessionId}`);
    return;
  }
  if (typeof params?.modelId !== "string" || params.modelId.length === 0) {
    sendError(id, -32602, "missing modelId");
    return;
  }
  try {
    await session.setModel(params.modelId);
    sendResult(id, {});
  } catch (err) {
    sendError(id, -32000, err.message ?? String(err));
  }
}

function handleSessionCancel(params) {
  const session = sessions.get(params?.sessionId);
  if (session) {
    log(`cancel ← session ${session.shortId}`);
    session.abort();
  }
}

// --- dispatch ------------------------------------------------------------------

async function handleMessage(msg) {
  const id = msg.id;
  const method = typeof msg.method === "string" ? msg.method : null;
  if (!method) {
    // Unsolicited response — nothing we requested; ignore.
    return;
  }
  const params = msg.params ?? {};

  switch (method) {
    case "initialize":
      handleInitialize(id, params);
      break;
    case "session/new":
      await handleSessionNew(id, params);
      break;
    case "session/prompt":
      await handleSessionPrompt(id, params);
      break;
    case "session/cancel":
      handleSessionCancel(params);
      break;
    case "session/load":
      if (id !== undefined) sendError(id, -32602, "session/load is not supported by pi-acp");
      break;
    case "authenticate":
      if (id !== undefined) sendError(id, -32601, "no authentication required");
      break;
    case "session/set_mode":
      if (id !== undefined) sendError(id, -32601, "not supported by pi-acp");
      break;
    case "session/set_model":
      await handleSessionSetModel(id, params);
      break;
    default:
      if (id !== undefined) sendError(id, -32601, `Method not found: ${method}`);
      else log(`ignoring unknown notification: ${method}`);
  }
}

// --- lifecycle -----------------------------------------------------------------

function die(reason, code) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(reason);
  for (const s of sessions.values()) s.dispose();
  process.exit(code);
}

process.on("SIGTERM", () => die("SIGTERM received — shutting down", 0));
process.on("SIGINT", () => die("SIGINT received — shutting down", 0));
process.on("SIGHUP", () => die("SIGHUP received — shutting down", 0));

log(
  `pi-acp v${VERSION} starting (pi=${config.piCommand} args=[${config.piArgs.join(" ")}] ` +
    `keepalive=${config.keepaliveSeconds}s ui=${config.uiPolicy} noSession=${config.noSession})`,
);

createJsonlReader(process.stdin, (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (err) {
    log(`malformed ACP line (ignored): ${err.message} — ${line.slice(0, 120)}`);
    return;
  }
  handleMessage(msg).catch((err) => log("handler error:", err?.stack ?? err));
});

process.stdin.on("end", () => {
  log("stdin closed — shutting down");
  die("stdin end", 0);
});
