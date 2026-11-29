#!/usr/bin/env node
/**
 * MCP server for the DreamHost API (v1). Runs over stdio.
 *
 * Environment:
 *   DREAMHOST_API_KEY    required  API key from https://panel.dreamhost.com/?tree=api.dashboard
 *   DREAMHOST_READ_ONLY  optional  "1" hides every tool that changes anything
 *   DREAMHOST_TIMEOUT_MS optional  per-request timeout, default 30000
 */
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { PANEL_KEYS_URL } from "./api.js";
import { isReadOnly } from "./registry.js";
import { createServer } from "./server.js";

if (!process.env.DREAMHOST_API_KEY?.trim()) {
  // Not fatal: the server still starts so the client can show its tools, and every call explains what is missing.
  console.error(`dreamhost-mcp-server: DREAMHOST_API_KEY is not set. Create a key at ${PANEL_KEYS_URL}`);
}

serveStdio(createServer);
console.error(`dreamhost-mcp-server running on stdio${isReadOnly() ? " (read-only mode)" : ""}`); // stderr: stdout carries the protocol
