// One ACP session == one `pi --mode rpc` child process (one per Buzz channel).
//
// Maps pi RPC events (JSONL on the child's stdout) to ACP `session/update`
// notifications, and translates ACP prompt/cancel into pi `prompt`/`abort`
// commands.
import { spawn } from "node:child_process";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { createJsonlReader, log } from "./util.js";

const TOOL_KINDS = {
  bash: "execute",
  read: "read",
  edit: "edit",
  write: "edit",
  ls: "search",
  grep: "search",
  find: "search",
  search: "search",
  rm: "delete",
  mv: "move",
  cp: "move",
};

function toolKind(name) {
  return TOOL_KINDS[String(name ?? "").toLowerCase()] ?? "other";
}

function toolTitle(name, args) {
  if (name === "bash" && typeof args?.command === "string") {
    const c = args.command.replace(/\s+/g, " ").trim();
    return c.length > 120 ? `${c.slice(0, 117)}...` : c || "bash";
  }
  return name || "tool";
}

/** pi content blocks -> ACP ToolCallContent blocks. */
function toAcpContent(blocks) {
  const out = [];
  if (!Array.isArray(blocks)) return out;
  for (const b of blocks) {
    if (b?.type === "text" && typeof b.text === "string") {
      out.push({ type: "content", content: { type: "text", text: b.text } });
    } else if (b?.type === "image" && typeof b.data === "string") {
      out.push({
        type: "content",
        content: { type: "image", mimeType: b.mimeType ?? "image/png", data: b.data },
      });
    }
  }
  return out;
}

export class PiSession {
  /**
   * @param {object} opts
   * @param {string} opts.id                 ACP session id
   * @param {string} opts.cwd                absolute working directory
   * @param {string|null} opts.appendSystemPrompt  appended to pi's system prompt
   * @param {string} opts.title              display title (from _meta.sessionTitle)
   * @param {object} opts.config             {piCommand, piArgs[], keepaliveSeconds, uiPolicy, noSession}
   */
  constructor({ id, cwd, appendSystemPrompt, title, config }) {
    this.id = id;
    this.shortId = id.slice(0, 8);
    this.cwd = cwd;
    this.appendSystemPrompt = appendSystemPrompt;
    this.title = title;
    this.config = config;

    this.child = null;
    this.alive = false;
    this.cancelled = false;
    this.lastAssistantStopReason = null;
    this.inFlight = null; // {resolve, reject}
    this.keepaliveTimer = null;
    this.announcedTools = new Set(); // toolCallIds for which a `tool_call` was emitted
    this.pendingRequests = new Map(); // pi request id -> {resolve, reject}
    this.onChildExit = null; // (code, signal) => void, set by the server
  }

  spawn() {
    const { piCommand, piArgs, noSession } = this.config;
    const args = ["--mode", "rpc", ...piArgs];
    if (noSession) args.push("--no-session");
    if (this.appendSystemPrompt) {
      args.push("--append-system-prompt", this.appendSystemPrompt);
    }
    log(`session ${this.shortId}${this.title ? ` (${this.title})` : ""}: spawning ${piCommand} ${args.map((a) => (a.length > 80 ? `…(${a.length}b)` : `"${a}"`)).join(" ")} in ${this.cwd}`);

    const child = spawn(piCommand, args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    this.child = child;
    this.alive = true;

    child.stderr.on("data", (d) => {
      process.stderr.write(`[pi:${this.shortId}] ${d}`);
    });
    child.on("error", (err) => {
      this.alive = false;
      log(`session ${this.shortId}: spawn error: ${err.message}`);
      this.rejectInFlight(new Error(`failed to spawn pi: ${err.message}`));
      this.onChildExit?.(null, null);
    });
    child.on("exit", (code, signal) => {
      this.alive = false;
      this.stopKeepalive();
      log(`session ${this.shortId}: pi exited (code=${code} signal=${signal})`);
      if (this.inFlight) {
        this.rejectInFlight(new Error("pi process exited unexpectedly"));
      }
      this.onChildExit?.(code, signal);
    });

    createJsonlReader(child.stdout, (line) => this.onPiLine(line));
  }

  writePi(cmd) {
    if (!this.alive || !this.child?.stdin?.writable) {
      throw new Error("pi process is not running");
    }
    this.child.stdin.write(JSON.stringify(cmd) + "\n");
  }

  /**
   * Send a pi RPC command and wait for its `response` (correlated by id).
   * @param {string} type  pi command type (e.g. "get_state", "set_model")
   * @param {object} [extra] extra command fields
   * @param {number} [timeoutMs]
   * @returns {Promise<object>} the `data` field of the response (or the full response)
   */
  requestPi(type, extra = {}, timeoutMs = 10_000) {
    if (!this.alive) {
      return Promise.reject(new Error("pi process is not running"));
    }
    const id = `piacp-${randomUUID()}`;
    const p = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`pi command '${type}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      t.unref?.();
      this.pendingRequests.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
    });
    try {
      this.writePi({ id, type, ...extra });
    } catch (err) {
      this.pendingRequests.delete(id);
      throw err;
    }
    return p;
  }

  /**
   * Send a prompt and resolve when the agent run settles.
   * @returns {Promise<{stopReason: string}>}
   */
  prompt({ text, images }) {
    if (this.inFlight) {
      return Promise.reject(new Error("prompt already in flight for this session"));
    }
    this.cancelled = false;
    this.lastAssistantStopReason = null;
    const cmd = { type: "prompt", message: text };
    if (images?.length) cmd.images = images;

    const p = new Promise((resolve, reject) => {
      this.inFlight = { resolve, reject };
    });
    try {
      this.writePi(cmd);
    } catch (err) {
      this.inFlight = null;
      throw err;
    }
    this.startKeepalive();
    return p;
  }

  /** ACP `session/cancel` -> pi `abort`. */
  abort() {
    if (!this.alive) return;
    this.cancelled = true;
    try {
      this.writePi({ type: "abort" });
    } catch (err) {
      log(`session ${this.shortId}: abort failed: ${err.message}`);
    }
  }

  dispose() {
    this.stopKeepalive();
    for (const { reject } of this.pendingRequests.values()) {
      reject(new Error("session disposed"));
    }
    this.pendingRequests.clear();
    if (this.alive) {
      this.child?.kill("SIGTERM");
    }
  }

  // --- keepalive ---------------------------------------------------------

  startKeepalive() {
    this.stopKeepalive();
    const secs = this.config.keepaliveSeconds;
    if (!secs || secs <= 0) return;
    // buzz-acp resets its idle timer on any valid JSON-RPC line from the agent;
    // pi streams deltas, but long silent tool calls (e.g. a quiet build) need
    // an explicit ping. Unknown update kinds are ignored by spec-compliant
    // clients and by buzz-acp (which debug-logs them).
    this.keepaliveTimer = setInterval(() => {
      if (!this.inFlight) {
        this.stopKeepalive();
        return;
      }
      this.emit({ sessionUpdate: "keepalive" });
    }, secs * 1000);
    this.keepaliveTimer.unref?.();
  }

  stopKeepalive() {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
  }

  // --- ACP emission ------------------------------------------------------

  /** Called by the server to deliver an update for this session. */
  emit(update) {
    this.onUpdate?.(update);
  }

  // --- pi event handling ---------------------------------------------------

  onPiLine(line) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      log(`session ${this.shortId}: non-JSON line from pi: ${line.slice(0, 200)}`);
      return;
    }
    switch (ev.type) {
      case "response":
        this.onResponse(ev);
        break;
      case "message_update":
        this.onMessageUpdate(ev);
        break;
      case "message_end":
        if (ev.message?.role === "assistant") {
          this.lastAssistantStopReason = ev.message.stopReason ?? null;
        }
        break;
      case "tool_execution_start":
        this.onToolStart(ev);
        break;
      case "tool_execution_update":
        this.onToolUpdate(ev);
        break;
      case "tool_execution_end":
        this.onToolEnd(ev);
        break;
      case "agent_settled":
        this.onSettled();
        break;
      case "extension_ui_request":
        this.onUiRequest(ev);
        break;
      case "compaction_start":
        log(`session ${this.shortId}: compaction started (${ev.reason ?? "?"})`);
        break;
      case "compaction_end":
        log(`session ${this.shortId}: compaction finished (aborted=${ev.aborted ?? false})`);
        break;
      case "extension_error":
        log(`session ${this.shortId}: extension error in ${ev.extensionPath ?? "?"} (${ev.event ?? "?"}): ${ev.error ?? ""}`);
        break;
      case "auto_retry_start":
        log(`session ${this.shortId}: auto-retry ${ev.attempt}/${ev.maxAttempts} after: ${ev.errorMessage ?? ""}`);
        break;
      case "queue_update":
      case "agent_start":
      case "agent_end":
      case "turn_start":
      case "turn_end":
      case "message_start":
        // informational; nothing to surface to ACP
        break;
      default:
        break; // ignore unknown future event types
    }
  }

  onResponse(ev) {
    // Correlated response to one of our requestPi() calls.
    if (ev.id && this.pendingRequests.has(ev.id)) {
      const { resolve, reject } = this.pendingRequests.get(ev.id);
      this.pendingRequests.delete(ev.id);
      if (ev.success) resolve(ev);
      else reject(new Error(`pi command '${ev.command}' failed: ${ev.error ?? "unknown error"}`));
      return;
    }
    if (ev.command === "prompt" && !ev.success && this.inFlight) {
      this.rejectInFlight(new Error(`pi rejected prompt: ${ev.error ?? "unknown error"}`));
    }
  }

  // --- model state (ACP `models` in session/new + session/set_model) -------

  /**
   * Query pi for the current model and the configured model catalog.
   * ACP modelId encoding: `provider/model-id` (pi's own pattern syntax),
   * unambiguous when several providers are configured.
   * @returns {Promise<{currentModelId: string|null, availableModels: Array}>}
   */
  async getModelState() {
    const stateP = this.requestPi("get_state", {}, 8000);
    const modelsP = this.requestPi("get_available_models", {}, 8000);
    const [stateResp, modelsResp] = await Promise.all([stateP, modelsP]);

    const encode = (m) => (m.provider ? `${m.provider}/${m.id}` : m.id);
    const currentModelId = stateResp?.data?.model?.id ? encode(stateResp.data.model) : null;

    const availableModels = (Array.isArray(modelsResp?.data?.models) ? modelsResp.data.models : [])
      .filter((m) => m && typeof m.id === "string")
      .map((m) => ({
        modelId: encode(m),
        name: typeof m.name === "string" && m.name ? m.name : m.id,
        description: m.provider ? `provider: ${m.provider}` : undefined,
      }));

    return { currentModelId, availableModels };
  }

  /** ACP `session/set_model` -> pi `set_model`. */
  async setModel(modelId) {
    const slash = String(modelId).indexOf("/");
    const extra = slash > 0 ? { provider: modelId.slice(0, slash), modelId: modelId.slice(slash + 1) } : { modelId: String(modelId) };
    log(`session ${this.shortId}: set_model ${JSON.stringify(extra)}`);
    await this.requestPi("set_model", extra, 15_000);
  }

  onMessageUpdate(ev) {
    const d = ev.assistantMessageEvent;
    if (!d) return;
    switch (d.type) {
      case "text_delta":
        if (typeof d.delta === "string" && d.delta.length > 0) {
          this.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: d.delta } });
        }
        break;
      case "thinking_delta":
        if (typeof d.delta === "string" && d.delta.length > 0) {
          this.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: d.delta } });
        }
        break;
      case "toolcall_end": {
        const tc = d.toolCall;
        if (tc?.id) {
          this.emit({
            sessionUpdate: "tool_call",
            toolCallId: String(tc.id),
            title: toolTitle(tc.name, tc.arguments),
            kind: toolKind(tc.name),
            status: "pending",
            rawInput: tc.arguments ?? {},
          });
          this.announcedTools.add(String(tc.id));
        }
        break;
      }
      default:
        break;
    }
  }

  ensureToolAnnounced(id, name, args) {
    const key = String(id);
    if (this.announcedTools.has(key)) return;
    this.announcedTools.add(key);
    this.emit({
      sessionUpdate: "tool_call",
      toolCallId: key,
      title: toolTitle(name, args),
      kind: toolKind(name),
      status: "pending",
      rawInput: args ?? {},
    });
  }

  onToolStart(ev) {
    this.ensureToolAnnounced(ev.toolCallId, ev.toolName, ev.args);
    this.emit({ sessionUpdate: "tool_call_update", toolCallId: String(ev.toolCallId), status: "in_progress" });
  }

  onToolUpdate(ev) {
    this.ensureToolAnnounced(ev.toolCallId, ev.toolName, ev.args);
    const content = toAcpContent(ev.partialResult?.content);
    const upd = { sessionUpdate: "tool_call_update", toolCallId: String(ev.toolCallId), status: "in_progress" };
    if (content.length) upd.content = content;
    this.emit(upd);
  }

  onToolEnd(ev) {
    this.ensureToolAnnounced(ev.toolCallId, ev.toolName, ev.args);
    const content = toAcpContent(ev.result?.content);
    const upd = {
      sessionUpdate: "tool_call_update",
      toolCallId: String(ev.toolCallId),
      status: ev.isError ? "failed" : "completed",
    };
    if (content.length) upd.content = content;
    this.emit(upd);
  }

  onSettled() {
    if (!this.inFlight) return; // settled with nothing pending (e.g. after a late abort)
    this.stopKeepalive();
    const stopReason = this.inFlightStopReason();
    log(`session ${this.shortId}: turn settled (${stopReason})`);
    this.inFlight.resolve({ stopReason });
    this.inFlight = null;
  }

  inFlightStopReason() {
    if (this.cancelled) return "cancelled";
    switch (this.lastAssistantStopReason) {
      case "length":
        return "max_tokens";
      default:
        return "end_turn";
    }
  }

  rejectInFlight(err) {
    this.stopKeepalive();
    this.inFlight?.reject(err);
    this.inFlight = null;
  }

  // --- extension UI dialogs (pi ctx.ui.* in RPC mode) -----------------------

  onUiRequest(req) {
    const policy = this.config.uiPolicy;
    let resp;
    switch (req.method) {
      case "select":
        resp =
          policy === "cancel"
            ? { cancelled: true }
            : { value: Array.isArray(req.options) && req.options.length > 0 ? req.options[0] : "" };
        break;
      case "confirm":
        resp = policy === "cancel" ? { cancelled: true } : { confirmed: true };
        break;
      case "input":
        resp = policy === "cancel" ? { cancelled: true } : { value: "" };
        break;
      case "editor":
        resp = policy === "cancel" ? { cancelled: true } : { value: req.prefill ?? "" };
        break;
      default:
        // fire-and-forget (notify, setStatus, ...): nothing to answer
        return;
    }
    log(`session ${this.shortId}: extension UI '${req.method}' (${req.title ?? ""}) auto-${policy === "cancel" ? "cancelled" : "answered"}`);
    try {
      this.writePi({ type: "extension_ui_response", id: req.id, ...resp });
    } catch (err) {
      log(`session ${this.shortId}: failed to answer UI request: ${err.message}`);
    }
  }
}
