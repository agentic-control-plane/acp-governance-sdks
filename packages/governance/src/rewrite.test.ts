/**
 * governed() declares output_rewrite and applies modified_tool_response.
 *
 * The gateway records a redaction as applied only when the caller declares
 * the `output_rewrite` capability, and returns the rewrite in the output's
 * own shape as `modified_tool_response`. These pin the request body and the
 * rule for which value the wrapped handler returns.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { configure } from "./config.js";
import { withContext } from "./context.js";
import { governed } from "./governed.js";
import { _resetUngovernedWarningsForTests, postToolOutput } from "./hook.js";

const GATEWAY = "https://gateway.test";
const realFetch = globalThis.fetch;
let dir: string;
let postBodies: Record<string, unknown>[];
let postAnswer: unknown;

function install() {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).slice(GATEWAY.length);
    const answer =
      path === "/govern/tool-use" ? { decision: "allow", reason: "" } : postAnswer;
    if (path === "/govern/tool-output") postBodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(answer), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
}

function lastBody(): Record<string, unknown> {
  return postBodies[postBodies.length - 1];
}

function run<I, O>(h: (input: I) => Promise<O>, input: I): Promise<O> {
  return withContext({ userToken: "tok" }, () => h(input));
}

describe("postToolOutput — capabilities", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acp-rewrite-test-"));
    process.env.ACP_LAPSE_LOG = join(dir, "lapse.log");
    configure({ baseUrl: GATEWAY });
    mock.method(console, "warn", () => {});
    _resetUngovernedWarningsForTests();
    postBodies = [];
    postAnswer = { action: "pass" };
    install();
  });
  afterEach(() => {
    mock.restoreAll();
    globalThis.fetch = realFetch;
    delete process.env.ACP_LAPSE_LOG;
    _resetUngovernedWarningsForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it("three arguments send no capabilities key", async () => {
    await run(() => postToolOutput("t", {}, "out"), undefined);
    assert.equal("capabilities" in lastBody(), false);
  });

  it("an empty list sends no capabilities key", async () => {
    await run(() => postToolOutput("t", {}, "out", { capabilities: [] }), undefined);
    assert.equal("capabilities" in lastBody(), false);
  });

  it("a non-empty list is sent", async () => {
    await run(() => postToolOutput("t", {}, "out", { capabilities: ["output_rewrite"] }), undefined);
    assert.deepEqual(lastBody().capabilities, ["output_rewrite"]);
  });

  it("an output at the limit keeps output_rewrite", async () => {
    await run(() => postToolOutput("t", {}, "x".repeat(200_000), { capabilities: ["output_rewrite"] }), undefined);
    assert.deepEqual(lastBody().capabilities, ["output_rewrite"]);
  });

  it("a truncated string output drops output_rewrite", async () => {
    await run(() => postToolOutput("t", {}, "x".repeat(200_001), { capabilities: ["output_rewrite"] }), undefined);
    assert.equal((lastBody().tool_output as string).length, 200_000);
    assert.equal("capabilities" in lastBody(), false);
  });
});

describe("governed() — output_rewrite", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "acp-rewrite-test-"));
    process.env.ACP_LAPSE_LOG = join(dir, "lapse.log");
    configure({ baseUrl: GATEWAY });
    mock.method(console, "warn", () => {});
    _resetUngovernedWarningsForTests();
    postBodies = [];
    postAnswer = { action: "pass" };
    install();
  });
  afterEach(() => {
    mock.restoreAll();
    globalThis.fetch = realFetch;
    delete process.env.ACP_LAPSE_LOG;
    _resetUngovernedWarningsForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  it("declares output_rewrite by default", async () => {
    await run(governed("t", async () => "out"), undefined);
    assert.deepEqual(lastBody().capabilities, ["output_rewrite"]);
  });

  it("with onRedact: \"keep\" sends no capability and keeps the original", async () => {
    postAnswer = { action: "redact", modified_tool_response: "[REDACTED]", modified_output: "[REDACTED]" };
    const r = await run(governed("t", async () => "a@b.c", { onRedact: "keep" }), undefined);
    assert.equal("capabilities" in lastBody(), false);
    assert.equal(r, "a@b.c");
  });

  it("a truncated string output sends no output_rewrite", async () => {
    await run(governed("t", async () => "x".repeat(200_001)), undefined);
    assert.equal(((lastBody().capabilities as string[] | undefined) ?? []).includes("output_rewrite"), false);
  });

  it("an object output returns a same-type modified_tool_response, not modified_output", async () => {
    postAnswer = {
      action: "redact",
      modified_tool_response: { email: "[REDACTED]" },
      modified_output: '{"email":"[REDACTED]"}',
    };
    const r = await run(governed("t", async () => ({ email: "a@b.c" })), undefined);
    assert.deepEqual(r, { email: "[REDACTED]" });
  });

  it("array and string rewrites of matching type are returned", async () => {
    postAnswer = { action: "redact", modified_tool_response: ["[REDACTED]"], modified_output: "x" };
    assert.deepEqual(await run(governed("l", async () => ["a@b.c"]), undefined), ["[REDACTED]"]);
    postAnswer = { action: "redact", modified_tool_response: "[REDACTED]", modified_output: "x" };
    assert.equal(await run(governed("s", async () => "a@b.c"), undefined), "[REDACTED]");
  });

  it("a mismatched-type modified_tool_response falls back to modified_output", async () => {
    postAnswer = {
      action: "redact",
      modified_tool_response: "[REDACTED]",
      modified_output: '{"email":"[REDACTED]"}',
    };
    const r = await run(governed("t", async () => ({ email: "a@b.c" })), undefined);
    assert.equal(r, '{"email":"[REDACTED]"}');
  });

  it("an object rewrite for an array output falls back", async () => {
    postAnswer = { action: "redact", modified_tool_response: { a: 1 }, modified_output: "fallback" };
    assert.equal(await run(governed("t", async () => ["a@b.c"]), undefined), "fallback");
  });

  it("null never matches", async () => {
    postAnswer = { action: "redact", modified_tool_response: null, modified_output: "fallback" };
    assert.equal(await run(governed("t", async () => null), undefined), "fallback");
  });

  it("a mismatched rewrite without redact returns the original", async () => {
    postAnswer = { action: "pass", modified_tool_response: "x", modified_output: "y" };
    assert.deepEqual(await run(governed("t", async () => ({ k: "v" })), undefined), { k: "v" });
  });

  it("block is unchanged even with a rewrite", async () => {
    postAnswer = { action: "block", reason: "secret in output", modified_tool_response: { email: "[REDACTED]" } };
    const r = await run(governed("t", async () => ({ email: "a@b.c" })), undefined);
    assert.equal(r, "tool_error: secret in output");
  });

  it("redact without a rewrite keeps returning modified_output", async () => {
    postAnswer = { action: "redact", modified_output: "[REDACTED]" };
    assert.equal(await run(governed("t", async () => "a@b.c"), undefined), "[REDACTED]");
  });
});
