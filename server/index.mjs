#!/usr/bin/env node
/**
 * Zero-dep stdio MCP server for Arch theological review and offline KJV lookup.
 * arch_review: ReviewRequest -> ReviewResult
 * Endpoint: POST https://arch.tnvolman.com/v1/review
 * Auth: X-API-Key from env ARCH_API_KEY
 * Fail closed: missing key or non-2xx -> MCP error (never invent ReviewResult).
 * kjv_lookup: local public-domain KJV text. No key, no network, no charge.
 */

import { createInterface } from "node:readline";
import { stdin as input, stdout as output, stderr as log } from "node:process";
import { lookupKjv } from "./kjv.mjs";

const BASE_URL = "https://arch.tnvolman.com";
const REVIEW_PATH = "/v1/review";
const MAX_TEXT = 50000;
const SERVER_INFO = { name: "arch", version: "1.1.1" };
const PROTOCOL_VERSION = "2024-11-05";
const MAX_IDEMPOTENCY_KEY = 255;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:~-]+$/;
const MAX_LOGGED_BODY = 300;

const TOOL = {
  name: "arch_review",
  description:
    "Review faith, Scripture, or doctrinal text before publishing it. POST /v1/review on https://arch.tnvolman.com. Returns only Arch's review, passed, suggestions, charge_id, billing_status, and meta. Each paid review costs $2.00 or less. Fails closed: missing ARCH_API_KEY or any non-2xx is an error, never a fabricated pass. Do not call for non-theological text.",
  inputSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "Required review body. Max 50000 characters.",
        maxLength: MAX_TEXT,
      },
      max_tokens: {
        type: "number",
        description: "Optional max tokens for the review response. Default 1024.",
      },
      payment_method_id: {
        type: "string",
        description: "Legacy optional payment method id.",
      },
      idempotency_key: {
        type: "string",
        description:
          "Optional idempotency key, 1 to 255 characters from A-Z a-z 0-9 . _ : ~ -. Anything else is rejected. When set, also sent as Idempotency-Key header.",
      },
    },
    required: ["text"],
  },
};

const KJV_TOOL = {
  name: "kjv_lookup",
  description:
    "Look up a King James Version verse or same-chapter verse range from the bundled public-domain KJV text. Offline: no API key, no network call, and no charge. Accepts references such as \"John 3:16\", \"Romans 8:28-30\", numbered books (\"1 John 4:8\"), and common abbreviations (\"Jn 3:16\", \"Rom 8:28\", \"1 Cor 13:4\"). Returns the verse text only. This is not a theological review; use arch_review for that. Unknown books, chapters, and verses return an error.",
  inputSchema: {
    type: "object",
    properties: {
      ref: {
        type: "string",
        description:
          'Bible reference, for example "John 3:16" or "Romans 8:28-30".',
      },
    },
    required: ["ref"],
  },
};

function send(msg) {
  output.write(JSON.stringify(msg) + "\n");
}

function okResult(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function errResult(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: "2.0", id, error });
}

function toolErrorContent(message) {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

function toolOkContent(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  };
}

function isSafeHeaderValue(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x09 || code === 0x20) continue;
    if (code >= 0x21 && code <= 0x7e) continue;
    if (code >= 0x80 && code <= 0xff) continue;
    return false;
  }
  return true;
}

/**
 * Strip secrets and control characters from upstream text before it is logged.
 * Called only from logUpstreamProblem (non-2xx and non-JSON 2xx). Successful
 * JSON 2xx review responses are returned as-is and do not go through this
 * function.
 */
function redactForLog(text, apiKey) {
  let out = String(text);
  if (apiKey) out = out.split(apiKey).join("[redacted]");
  out = out
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bBasic\s+[A-Za-z0-9+/]+=*/gi, "Basic [redacted]")
    .replace(/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]+/g, "[redacted]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]")
    .replace(/\bwhsec_[A-Za-z0-9+/=_-]+/g, "[redacted]")
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/g, "$1[redacted]@")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[redacted]")
    .replace(/x-api-key["']?\s*[:=]\s*["']?[^\s"',}]+/gi, "x-api-key: [redacted]")
    .replace(/[A-Za-z0-9_-]{24,}/g, "[redacted]")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, " ");
  return out.slice(0, MAX_LOGGED_BODY);
}

function logUpstreamProblem(kind, res, raw, apiKey) {
  const contentType = res.headers && res.headers.get("content-type");
  log.write(
    "arch-mcp: " +
      kind +
      " status=" +
      res.status +
      " content_type=" +
      JSON.stringify(redactForLog(contentType || "", apiKey)) +
      " body_bytes=" +
      Buffer.byteLength(raw, "utf8") +
      " body_excerpt=" +
      JSON.stringify(redactForLog(raw, apiKey)) +
      "\n"
  );
}

function validateIdempotencyKey(value) {
  if (typeof value !== "string") {
    return "Invalid ReviewRequest: idempotency_key must be a string.";
  }
  if (value.length === 0) {
    return "Invalid ReviewRequest: idempotency_key must not be empty.";
  }
  if (value.length > MAX_IDEMPOTENCY_KEY) {
    return (
      "Invalid ReviewRequest: idempotency_key must be at most " +
      MAX_IDEMPOTENCY_KEY +
      " characters."
    );
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(value)) {
    return "Invalid ReviewRequest: idempotency_key may only contain letters, digits, and . _ : ~ - (no spaces or other characters).";
  }
  return null;
}

async function callArchReview(args) {
  const rawKey = process.env.ARCH_API_KEY;
  const apiKey = typeof rawKey === "string" ? rawKey.trim() : "";
  if (!apiKey) {
    return toolErrorContent(
      "ARCH_API_KEY is missing or empty. Configure it under Plugins -> Configure (variable ARCH_API_KEY). No ReviewResult invented."
    );
  }
  if (!isSafeHeaderValue(apiKey)) {
    return toolErrorContent(
      "ARCH_API_KEY is not a usable header value. No ReviewResult invented."
    );
  }

  if (!args || typeof args.text !== "string") {
    return toolErrorContent("Invalid ReviewRequest: text (string) is required.");
  }
  if (args.text.length === 0) {
    return toolErrorContent("Invalid ReviewRequest: text must be non-empty.");
  }
  if (args.text.length > MAX_TEXT) {
    return toolErrorContent(
      "Invalid ReviewRequest: text exceeds " + MAX_TEXT + " characters."
    );
  }

  const body = { text: args.text };
  if (args.max_tokens !== undefined) {
    if (typeof args.max_tokens !== "number" || !Number.isFinite(args.max_tokens)) {
      return toolErrorContent("Invalid ReviewRequest: max_tokens must be a number.");
    }
    body.max_tokens = args.max_tokens;
  }
  if (args.payment_method_id !== undefined) {
    if (typeof args.payment_method_id !== "string") {
      return toolErrorContent(
        "Invalid ReviewRequest: payment_method_id must be a string."
      );
    }
    body.payment_method_id = args.payment_method_id;
  }
  if (args.idempotency_key !== undefined) {
    const idempotencyProblem = validateIdempotencyKey(args.idempotency_key);
    if (idempotencyProblem) return toolErrorContent(idempotencyProblem);
    body.idempotency_key = args.idempotency_key;
  }

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-API-Key": apiKey,
  };
  if (body.idempotency_key !== undefined) {
    headers["Idempotency-Key"] = body.idempotency_key;
  }

  let res;
  try {
    res = await fetch(BASE_URL + REVIEW_PATH, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify(body),
    });
  } catch {
    return toolErrorContent(
      "Arch request failed (network). No ReviewResult invented."
    );
  }

  const raw = await res.text();
  if (res.status < 200 || res.status >= 300) {
    const hints = {
      401: "bad API key",
      400: "bad text",
      402: "no payment method or payment declined",
      429: "rate limit (60/minute)",
      503: "upstream unavailable",
    };
    const hint = hints[res.status] ? " (" + hints[res.status] + ")" : "";
    logUpstreamProblem("upstream_error", res, raw, apiKey);
    return toolErrorContent(
      "Arch /v1/review returned HTTP " +
        res.status +
        hint +
        ". The response details were not shown. No ReviewResult invented."
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logUpstreamProblem("non_json_2xx", res, raw, apiKey);
    return toolErrorContent(
      "Arch returned a non-JSON response (HTTP " +
        res.status +
        "). The response details were not shown. No ReviewResult invented."
    );
  }

  return toolOkContent(parsed);
}

function callKjvLookup(args) {
  if (!args || typeof args.ref !== "string") {
    return toolErrorContent(
      'kjv_lookup requires ref (string), for example "John 3:16" or "Romans 8:28-30".'
    );
  }
  const found = lookupKjv(args.ref);
  if (!found.ok) return toolErrorContent(found.error);
  return toolOkContent(found.result);
}

async function handle(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  if (method === "notifications/initialized" || method === "initialized") {
    return;
  }

  if (id === undefined || id === null) {
    return;
  }

  try {
    switch (method) {
      case "initialize":
        okResult(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });
        break;
      case "ping":
        okResult(id, {});
        break;
      case "tools/list":
        okResult(id, { tools: [TOOL, KJV_TOOL] });
        break;
      case "tools/call": {
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        if (name === "arch_review") {
          const result = await callArchReview(args);
          okResult(id, result);
          break;
        }
        if (name === "kjv_lookup") {
          okResult(id, callKjvLookup(args));
          break;
        }
        okResult(id, toolErrorContent("Unknown tool: " + name));
        break;
      }
      default:
        errResult(id, -32601, "Method not found: " + method);
    }
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    errResult(id, -32603, message);
  }
}

const rl = createInterface({ input, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch (e) {
    log.write("arch-mcp: invalid JSON line: " + e.message + "\n");
    return;
  }
  handle(msg).catch((e) => {
    log.write(
      "arch-mcp: handler error: " + (e && e.message ? e.message : e) + "\n"
    );
  });
});

rl.on("close", () => {
  process.exit(0);
});
