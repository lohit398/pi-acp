// Smoke test: speaks ACP to pi-acp exactly like buzz-acp would.
//   initialize → session/new → session/prompt (with tool use) → session/cancel
// Usage: node test/smoke.js   (env: PI_ACP_PI_COMMAND, PI_ACP_PI_ARGS, ... pass through)
import { spawn } from "node:child_process";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BIN = path.join(ROOT, "bin", "pi-acp.js");

const workdir = mkdtempSync(path.join(tmpdir(), "pi-acp-test-"));
const OVERALL_TIMEOUT_MS = 240_000;

let failed = false;
function check(name, cond, extra = "") {
  const mark = cond ? "PASS" : "FAIL";
  console.log(`  [${mark}] ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failed = true;
}

const child = spawn(process.execPath, [BIN], {
  cwd: ROOT,
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, PI_ACP_KEEPALIVE_SECONDS: process.env.PI_ACP_KEEPALIVE_SECONDS ?? "10" },
});
child.stderr.on("data", (d) => process.stderr.write(d));

let buffer = "";
const pending = new Map(); // id -> {resolve}
const updates = []; // {sessionId, update}
const childLines = [];

function respond(id, result) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
function notify(method, params) {
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
}
function request(method, params, timeoutMs = 180_000) {
  const id = `t-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const p = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), timeoutMs);
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  return p;
}

child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    childLines.push(line);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method === "session/update") {
      updates.push(msg.params);
    }
  }
});

const timer = setTimeout(() => {
  console.error("OVERALL TIMEOUT — dumping last lines:");
  for (const l of childLines.slice(-15)) console.error(l);
  child.kill("SIGKILL");
  process.exit(1);
}, OVERALL_TIMEOUT_MS);

try {
  // 1. initialize
  console.log("1) initialize");
  const init = await request("initialize", {
    protocolVersion: 2,
    clientCapabilities: { auth: { terminal: true } },
    clientInfo: { name: "smoke-test", version: "0.0.1" },
  });
  check("initialize returns protocolVersion 2", init?.protocolVersion === 2, JSON.stringify(init?.protocolVersion));
  check("agentInfo.name is pi-acp", init?.agentInfo?.name === "pi-acp");

  // 2. session/new (buzz-acp sends cwd + mcpServers + systemPrompt)
  console.log("2) session/new");
  const sysPrompt = "You are a test agent. Be concise. Complete the task with your tools.";
  const sn = await request("session/new", {
    cwd: workdir,
    mcpServers: [{ name: "fake-buzz", command: "/nonexistent", args: [], env: [] }],
    systemPrompt: sysPrompt,
    _meta: { sessionTitle: "smoke" },
  });
  check("session/new returns sessionId", typeof sn?.sessionId === "string" && sn.sessionId.length > 0);
  const sessionId = sn.sessionId;
  const modelIds = (sn?.models?.availableModels ?? []).map((m) => m.modelId);
  check("session/new reports models", modelIds.length > 0, `n=${modelIds.length}: ${modelIds.join(", ")}`);
  check("session/new reports currentModelId", typeof sn?.models?.currentModelId === "string", sn?.models?.currentModelId ?? "(none)");
  await new Promise((r) => setTimeout(r, 500)); // let pi child settle

  // 3. prompt with tool use
  console.log("3) session/prompt (tool use)");
  updates.length = 0;
  // buzz-acp sends the prompt under the `prompt` key (ACP v2 wire shape).
  const promptP = request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Create a file named hello.txt in the working directory containing exactly: hi. Then reply in one short sentence." }],
  });
  const res = await promptP;
  const toolCalls = updates.filter((u) => u.update.sessionUpdate === "tool_call");
  const toolDone = updates.filter(
    (u) => u.update.sessionUpdate === "tool_call_update" && (u.update.status === "completed" || u.update.status === "failed"),
  );
  const textChunks = updates.filter((u) => u.update.sessionUpdate === "agent_message_chunk");
  const fileOk = existsSync(path.join(workdir, "hello.txt"));
  check("stopReason is end_turn", res?.stopReason === "end_turn", JSON.stringify(res));
  check("saw >=1 tool_call update", toolCalls.length >= 1, `n=${toolCalls.length}`);
  check("saw >=1 completed/failed tool_call_update", toolDone.length >= 1, `n=${toolDone.length}`);
  check("saw agent_message_chunk text", textChunks.length >= 1, `n=${textChunks.length}`);
  check("hello.txt was created in cwd", fileOk);

  // 4. cancel mid-turn
  console.log("4) session/cancel");
  updates.length = 0;
  const longP = request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: "Count up from 1, writing one number per line. Keep counting as long as you can." }],
  });
  // wait until we see the first visible activity, then cancel
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (updates.some((u) => u.update.sessionUpdate === "agent_message_chunk" || u.update.sessionUpdate === "tool_call")) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  notify("session/cancel", { sessionId });
  const res2 = await longP;
  check("cancel yields stopReason cancelled", res2?.stopReason === "cancelled", JSON.stringify(res2));

  // 5. set_model (switch to the current model — must succeed)
  console.log("5) session/set_model");
  if (sn?.models?.currentModelId) {
    const sm = await request("session/set_model", { sessionId, modelId: sn.models.currentModelId });
    check("set_model succeeds", sm !== undefined);
  } else {
    check("set_model skipped (no current model)", true);
  }

  // 6. legacy `content` key (ACP v1 clients) still works
  console.log("6) session/prompt with legacy `content` key");
  let legacyErr = null;
  let legacyRes = null;
  try {
    legacyRes = await request("session/prompt", {
      sessionId,
      content: [{ type: "text", text: "Reply with exactly: OK" }],
    });
  } catch (e) {
    legacyErr = e;
  }
  check("legacy content key accepted", legacyErr === null && legacyRes?.stopReason === "end_turn", legacyErr?.message ?? JSON.stringify(legacyRes));

  // 7. unknown session → error
  console.log("7) unknown session");
  let err = null;
  try {
    await request("session/prompt", { sessionId: "nope", prompt: [{ type: "text", text: "x" }] });
  } catch (e) {
    err = e;
  }
  check("unknown session rejected", err !== null, err?.message ?? "no error thrown");
} catch (err) {
  failed = true;
  console.error("SMOKE ERROR:", err);
}

child.kill("SIGTERM");
clearTimeout(timer);
console.log(failed ? "\nSMOKE: FAILED" : "\nSMOKE: PASSED");
process.exit(failed ? 1 : 0);
