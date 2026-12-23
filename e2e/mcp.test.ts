/**
 * POST /mcp of the self-hosted runtime on workerd, over a real port: the official MCP clients of both eras, the
 * Tasks package, and raw requests for what the clients never send.
 */
import { fileURLToPath } from "node:url";
import { Client as ModernClient, StreamableHTTPClientTransport as ModernTransport } from "@modelcontextprotocol/client";
import { createTaskSessionFromClient, resultFromTaskOutcome, type RawClientDispatch } from "@modelcontextprotocol/ext-tasks/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const VERSION = "2026-07-28";
const TASKS = "io.modelcontextprotocol/tasks";
const secret = "sk_e2e_secret_value";

async function serve(entry: string, bindings: Record<string, string>) {
  const out = await build({
    entryPoints: [fileURLToPath(new URL(`./fixtures/${entry}`, import.meta.url))],
    bundle: true, format: "esm", platform: "neutral", target: "es2022", external: ["cloudflare:workers"],
    conditions: ["workerd", "worker", "import"], mainFields: ["module", "main"], write: false,
  });
  const mf = new Miniflare({
    modules: true, script: out.outputFiles[0]!.text, host: "127.0.0.1", port: 0,
    compatibilityDate: "2025-09-01", compatibilityFlags: ["nodejs_compat"],
    durableObjects: { ACTUATOR: { className: "ActuatorObject", useSQLite: true } }, bindings,
  });
  return { mf, base: (await mf.ready).toString().replace(/\/$/, "") };
}

let booking: Awaited<ReturnType<typeof serve>>;
let keyed: Awaited<ReturnType<typeof serve>>;
beforeAll(async () => {
  const tokens = { ACTUATE_TOKEN: "admin", ACTUATE_RUN_TOKEN: "agent" };
  [booking, keyed] = await Promise.all([
    serve("entry.ts", { ...tokens, ACTUATE_CONFIG: JSON.stringify({ apiKey: secret }) }),
    serve("keyed-entry.ts", tokens),
  ]);
}, 60_000);
afterAll(() => Promise.all([booking?.mf.dispose(), keyed?.mf.dispose()]));

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const text = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text;
/** The JSON at the end of a receipt or on a tool error's second line. */
const tail = (result: unknown) => JSON.parse(/\{.*\}$/s.exec(text(result))![0]) as any;

async function post(base: string, body: unknown, headers: Record<string, string> = bearer("agent")) {
  const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const raw = await res.text();
  return { status: res.status, headers: res.headers, body: raw ? (JSON.parse(raw) as any) : null };
}

/** A 2026-07-28 request with its mirrored headers. */
function modern(base: string, method: string, params: Record<string, unknown> = {}, opts: { tasks?: boolean; token?: string; headers?: Record<string, string> } = {}) {
  const name = (params.taskId ?? params.name) as string | undefined;
  const _meta = {
    ...(params._meta as object),
    "io.modelcontextprotocol/protocolVersion": VERSION,
    "io.modelcontextprotocol/clientCapabilities": opts.tasks ? { extensions: { [TASKS]: {} } } : {},
  };
  return post(base, { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }, {
    ...bearer(opts.token ?? "agent"), "mcp-protocol-version": VERSION, "mcp-method": method, ...(name ? { "mcp-name": name } : {}), ...opts.headers,
  });
}

const run = async (base: string, runId: string) => (await (await fetch(`${base}/runs/${runId}`, { headers: bearer("admin") })).json()) as any;

describe("official clients", () => {
  it("lists and calls the tool with the 1.x client, and reads a waiting run back once a person approved it", async () => {
    const client = new Client({ name: "legacy", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${booking.base}/mcp`), { requestInit: { headers: bearer("agent") } }));
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["e2e_booking", "actuate_get_run"]);
      expect(tools[0]).toMatchObject({ inputSchema: { type: "object", required: ["name", "mode"] }, annotations: { destructiveHint: true, openWorldHint: true } });

      const waiting = await client.callTool({ name: "e2e_booking", arguments: { name: "Aina", mode: "approval" } });
      expect(waiting.isError).toBeFalsy();
      const receipt = tail(waiting);
      expect(receipt).toMatchObject({ status: "WAITING", waitingFor: "approval", step: "ok" });
      expect(text(waiting)).toContain("an agent cannot approve it");
      expect(await run(booking.base, receipt.runId)).toMatchObject({ trigger: { kind: "mcp" }, status: "WAITING" });

      // The agent's token still can't let its own run through.
      const own = await fetch(`${booking.base}/runs/${receipt.runId}/approvals/ok/approve`, { method: "POST", headers: bearer("agent") });
      expect(own.status).toBe(403);
      await own.body?.cancel();
      expect(tail(await client.callTool({ name: "actuate_get_run", arguments: { runId: receipt.runId } }))).toMatchObject({ status: "WAITING" });

      await (await fetch(`${booking.base}/runs/${receipt.runId}/approvals/ok/approve`, { method: "POST", headers: bearer("admin") })).text();
      const done = await client.callTool({ name: "actuate_get_run", arguments: { runId: receipt.runId } });
      expect(JSON.parse(text(done))).toEqual({ status: "APPROVED" });
    } finally {
      await client.close();
    }
  });

  it("follows a run as a task with the 2.x client and the Tasks package", async () => {
    const url = new URL(`${booking.base}/mcp`);
    const clientInfo = { name: "modern", version: "1.0.0" };
    const requestInit = { headers: bearer("agent") };
    const client = new ModernClient(clientInfo, { versionNegotiation: { mode: { pin: VERSION } } });
    await client.connect(new ModernTransport(url, { requestInit }));
    expect(client.getProtocolEra()).toBe("modern");
    expect(client.getServerCapabilities()?.extensions?.[TASKS]).toEqual({});

    // The Tasks package sends its requests through a function the host supplies: here, a second official transport.
    const wire = new ModernTransport(url, { requestInit });
    const pending = new Map<number, (m: any) => void>();
    wire.onmessage = (m: any) => pending.get(m.id)?.(m);
    await wire.start();
    let id = 1_000;
    const rawDispatch: RawClientDispatch = async (request) => {
      const mine = id++;
      const answered = new Promise<any>((resolve) => pending.set(mine, resolve));
      await wire.send({ jsonrpc: "2.0", id: mine, ...(request as object) } as never);
      const m = await answered;
      return m.error ? { kind: "error", error: m.error } : { kind: "result", result: m.result };
    };
    const session = createTaskSessionFromClient(client, { endpointId: url.href, rawDispatch, v2RequestFraming: { protocolVersion: VERSION, clientInfo, clientCapabilities: {} } });
    try {
      const execution = await session.callTool("e2e_booking", { name: "Aina", mode: "sleep" });
      expect(execution.kind).toBe("task");
      const { outcome } = await execution.settle({});
      expect(outcome.status).toBe("completed");
      expect(JSON.parse(text(resultFromTaskOutcome(outcome)))).toEqual({ status: "WOKE" });
    } finally {
      await session.close();
      await wire.close();
      await client.close();
    }
  });
});

describe("who may call it", () => {
  it("needs a token, and takes only POST", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await post(booking.base, list, {})).status).toBe(401);
    expect((await post(booking.base, list, bearer("wrong"))).status).toBe(401);
    const get = await fetch(`${booking.base}/mcp`, { headers: bearer("agent") });
    expect([get.status, get.headers.get("allow")]).toEqual([405, "POST"]);
  });

  it("cancels a task for the owner only", async () => {
    const started = await modern(booking.base, "tools/call", { name: "e2e_booking", arguments: { name: "Aina", mode: "payment" } }, { tasks: true });
    expect(started.body.result).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 60_000 });
    const { taskId } = started.body.result;
    expect(await modern(booking.base, "tasks/cancel", { taskId }, { tasks: true })).toMatchObject({ status: 200, body: { result: { resultType: "complete" } } });
    expect((await run(booking.base, taskId)).status).toBe("WAITING");
    await modern(booking.base, "tasks/cancel", { taskId }, { tasks: true, token: "admin" });
    expect((await modern(booking.base, "tasks/get", { taskId }, { tasks: true })).body.result.status).toBe("cancelled");
  });
});

describe("tool results", () => {
  const call = async (args: object, opts?: Parameters<typeof modern>[3]) => (await modern(booking.base, "tools/call", { name: "e2e_booking", arguments: args }, opts)).body.result;

  it("refuses bad arguments by field, before any run", async () => {
    const before = ((await (await fetch(`${booking.base}/runs`, { headers: bearer("admin") })).json()) as unknown[]).length;
    const result = await call({ name: 5, mode: "sleep" });
    expect(result.isError).toBe(true);
    expect(tail(result)).toMatchObject({ code: "INVALID_ARGUMENTS", retryable: false, issues: [{ path: "/name", message: expect.stringContaining("string") }] });
    expect(((await (await fetch(`${booking.base}/runs`, { headers: bearer("admin") })).json()) as unknown[]).length).toBe(before);
  });

  it("carries a ToolError beside RUN_FAILED, and never a secret", async () => {
    const result = await call({ name: "later", mode: "refuse" }, { tasks: true });
    expect(result._meta["run.actuate/error"]).toMatchObject({ code: "RUN_FAILED", retryable: true, step: "check", tool: { code: "FULLY_BOOKED", details: { next: "2026-12-01" } } });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(await call({ name: "Aina", mode: "leak" }))).toContain('[secret]');
    const failed = await call({ name: "fail", mode: "leak" });
    expect(failed.isError).toBe(true);
    expect(JSON.stringify(failed)).not.toContain(secret);
  });

  it("answers an unknown run and an unknown tool", async () => {
    const missing = (await modern(booking.base, "tools/call", { name: "actuate_get_run", arguments: { runId: "run_nope" } })).body.result;
    expect(tail(missing)).toEqual({ code: "NOT_FOUND", retryable: false });
    expect((await modern(booking.base, "tools/call", { name: "nope" })).body.error).toMatchObject({ code: -32602, message: "Unknown tool: nope" });
    expect((await modern(booking.base, "tasks/get", { taskId: "run_nope" }, { tasks: true })).body.error).toMatchObject({ code: -32602 });
  });
});

describe("a repeated call", () => {
  const runIdOf = (result: any) => tail(result).runId as string;

  it("returns the first run for the client's own key", async () => {
    const call = (key: string) => modern(booking.base, "tools/call", { name: "e2e_booking", arguments: { name: "Aina", mode: "payment" }, _meta: { "run.actuate/idempotencyKey": key } });
    const first = runIdOf((await call("k1")).body.result);
    expect(runIdOf((await call("k1")).body.result)).toBe(first);
    expect(runIdOf((await call("k2")).body.result)).not.toBe(first);
  });

  it("returns the first run for the same request id in one legacy session, and not in another", async () => {
    const open = async () => (await post(booking.base, { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-11-25" } })).headers.get("mcp-session-id")!;
    const call = (session: string) =>
      post(booking.base, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "e2e_booking", arguments: { name: "Aina", mode: "payment" } } }, { ...bearer("agent"), "mcp-session-id": session });
    const [a, b] = [await open(), await open()];
    const first = runIdOf((await call(a)).body.result);
    expect(runIdOf((await call(a)).body.result)).toBe(first);
    expect(runIdOf((await call(b)).body.result)).not.toBe(first);
  });

  it("returns the first run for the same key fields, with no key from the client", async () => {
    const call = (orderId: string, note: string) => modern(keyed.base, "tools/call", { name: "e2e_keyed", arguments: { orderId, mode: "approve", note } });
    expect((await modern(keyed.base, "tools/list")).body.result.tools[0].annotations.idempotentHint).toBe(true);
    const first = runIdOf((await call("A-1", "one")).body.result);
    expect(runIdOf((await call("A-1", "two")).body.result)).toBe(first);
    expect(runIdOf((await call("A-2", "one")).body.result)).not.toBe(first);
  });
});

describe("the protocol's own errors", () => {
  it("refuses headers that don't match the body, and versions it doesn't speak", async () => {
    expect((await modern(booking.base, "tools/list", {}, { headers: { "mcp-method": "tools/call" } })).body.error.code).toBe(-32020);
    expect((await modern(booking.base, "tools/call", { name: "e2e_booking" }, { headers: { "mcp-name": "other" } })).body.error.code).toBe(-32020);
    const future = { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2030-01-01" } } };
    expect(await post(booking.base, future, { ...bearer("agent"), "mcp-protocol-version": "2030-01-01" })).toMatchObject({ status: 400, body: { error: { code: -32022, data: { requested: "2030-01-01" } } } });
    expect((await modern(booking.base, "tasks/get", { taskId: "run_x" })).body.error.code).toBe(-32021);
    expect(await modern(booking.base, "resources/list")).toMatchObject({ status: 404, body: { error: { code: -32601 } } });
  });

  it("answers malformed messages and notifications", async () => {
    expect(await post(booking.base, "{nope")).toMatchObject({ status: 400, body: { id: null, error: { code: -32700 } } });
    expect(await post(booking.base, [])).toMatchObject({ status: 400, body: { error: { code: -32600 } } });
    expect(await post(booking.base, { jsonrpc: "2.0", method: "notifications/initialized" })).toMatchObject({ status: 202, body: null });
  });
});
