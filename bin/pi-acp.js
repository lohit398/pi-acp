#!/usr/bin/env node
// pi-acp — ACP adapter for the pi coding agent.
// Speaks ACP (JSON-RPC 2.0, NDJSON) on stdio; drives `pi --mode rpc` child processes.
//
// Tolerate the legacy "acp" subcommand that buzz-acp passes by default for
// goose-style agents (`goose acp`): it is a no-op here.
if (process.argv[2] === "acp") {
  process.argv.splice(2, 1);
}

await import("../src/index.js");
