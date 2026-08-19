// Shared utilities: strict-JSONL reader (per pi RPC framing rules) and logging.
import process from "node:process";

/**
 * Line reader that splits on LF only (strips optional trailing CR).
 *
 * Node's `readline` is NOT protocol-compliant here: it also splits on
 * U+2028/U+2029, which are valid inside JSON strings (see pi RPC docs).
 */
export function createJsonlReader(stream, onLine) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.trim().length === 0) continue;
      try {
        onLine(line);
      } catch (err) {
        log("line handler error:", err?.stack ?? err);
      }
    }
  });
  stream.on("end", () => {
    let line = buffer;
    buffer = "";
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim().length > 0) onLine(line);
  });
}

export function log(...args) {
  const ts = new Date().toISOString();
  process.stderr.write(`[pi-acp ${ts}] ${args.map(formatArg).join(" ")}\n`);
}

function formatArg(a) {
  if (typeof a === "string") return a;
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
}
