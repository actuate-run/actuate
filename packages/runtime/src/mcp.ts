import type { Json } from "@actuate/sdk";
import type { RunRecord, StepRecord } from "./manager.js";
import type { McpToolEntry } from "./mcp-tool.js";

/**
 * MCP over Streamable HTTP for one actuator: `POST /mcp` of `createRuntime` (self-hosting and `actuate dev`).
 * JSON responses only, never a server-initiated stream. The actuator is one tool, next to `actuate_get_run`.
 *
 * Two eras, picked per request:
 * - 2026-07-28: stateless. Every request carries its protocol version and client capabilities in `_meta`, mirrored
 *   into the MCP-Protocol-Version, Mcp-Method and Mcp-Name headers. Clients that declare the Tasks extension
 *   (`io.modelcontextprotocol/tasks`) get a task for a run that isn't done yet.
 * - 2025-11-25 and earlier: `initialize` picks the version and mints an Mcp-Session-Id, used only to recognise a
 *   retried tool call.
 *
 * Answers have the hosted platform's shapes (receipts, tool errors, tasks), so an agent set up against
 * `actuate dev` meets nothing new after `actuate deploy`.
 */
export const MCP_MODERN_VERSIONS: readonly string[] = ["2026-07-28"];
export const MCP_LEGACY_VERSIONS: readonly string[] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SUPPORTED_VERSIONS = [...MCP_MODERN_VERSIONS, ...MCP_LEGACY_VERSIONS];

/** The tool every endpoint has besides the actuator: reads a run that was still waiting when its tool call returned. */
export const RUN_STATUS_TOOL = "actuate_get_run";

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
// Reserved by the 2026-07-28 specification.
const HEADER_MISMATCH = -32020;
const MISSING_REQUIRED_CLIENT_CAPABILITY = -32021;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
/** Where a tool error's object also goes, for clients that read `_meta` rather than parse text. */
const ERROR_META = "run.actuate/error";
/** The run behind a task, machine-readable. */
const TASK_RUN_META = "run.actuate/run";
/** Explicit idempotency keys in tools/call `_meta`, preferred first. */
const IDEMPOTENCY_META_KEYS = ["run.actuate/idempotencyKey", "actuate/idempotencyKey", "idempotencyKey"];

const SERVER_INFO = { name: "actuate-runtime", title: "Actuate", version: "1.0.0" };
const INSTRUCTIONS =
  "Each tool is a deterministic actuator: arguments are validated before any code runs. A tool that returns status WAITING is sleeping, or waiting for an event or a person: its receipt says which (waitingFor, step). " +
  `Call ${RUN_STATUS_TOOL} with its runId for the result. Only a person may approve or answer: never do it for them, by any route. Don't repeat a call whose run is still going.`;

type Id = string | number | null | undefined;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface McpInputIssue {
  /** A JSON Pointer to the field, such as "/amount". */
  path: string;
  message: string;
}

/** The keys a tools/call carries; with `idempotencyKey` (the client's own) no other key applies. */
export interface McpRunKeys {
  idempotencyKey?: string;
  /** A legacy session's JSON-RPC id: recognises a retry, next to a key derived from the input. */
  sessionKey?: string;
}

/** What the endpoint needs from the runtime that serves it. */
export interface McpHost {
  tool: McpToolEntry;
  /** Validate the arguments and start a run, or return the run a key already names. */
  start(args: Json, keys: McpRunKeys): Promise<{ run: RunRecord } | { issues: McpInputIssue[] }>;
  getRun(runId: string): { run: RunRecord; steps: readonly StepRecord[] } | null;
  /** Present only when the caller may cancel runs (the owner, never an agent's run token). */
  cancel?(runId: string): void;
  now(): number;
}

export interface McpHttpResponse {
  status: 200 | 202 | 400 | 404;
  /** Null: no body (a notification was accepted). */
  body: object | null;
  /** Legacy sessions only: goes in Mcp-Session-Id. */
  sessionId?: string;
}

const rpcError = (id: Id, code: number, message: string, data?: unknown) => ({
  jsonrpc: "2.0" as const,
  id: id ?? null,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
});
const rpcResult = (id: Id, result: unknown) => ({ jsonrpc: "2.0" as const, id: id ?? null, result });
const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const iso = (ms: number) => new Date(ms).toISOString();

/** The answer to a body that isn't JSON. */
export const mcpParseError = (): McpHttpResponse => ({ status: 400, body: rpcError(null, PARSE_ERROR, "Parse error") });

/** Whether this message starts a run. Everything else on the endpoint only reads (or cancels). */
export function mcpStartsRun(body: unknown): boolean {
  const msg = record(body);
  return msg?.method === "tools/call" && record(msg.params)?.name !== RUN_STATUS_TOOL;
}

// ---------------------------------------------------------------- tool results

function toolError(message: string, error: { code: string; retryable: boolean; [k: string]: unknown }): ToolCallResult {
  return { isError: true, content: [{ type: "text", text: `${message}\n${JSON.stringify(error)}` }], _meta: { [ERROR_META]: error } };
}

const runStatusTool = {
  name: RUN_STATUS_TOOL,
  title: "Get run status",
  description:
    "Get the status and result of an Actuate run started by another tool. Use it when a tool returned status WAITING (the run is sleeping, waiting for an event, or waiting for a human approval).",
  inputSchema: {
    type: "object",
    properties: { runId: { type: "string", description: "The runId returned by the tool call" } },
    required: ["runId"],
  },
  annotations: { title: "Get run status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const WAIT_KINDS = { SLEEPING: "sleep", WAITING_EVENT: "event", WAITING_APPROVAL: "approval", WAITING_INPUT: "input", RETRYING: "retry" } as const;
type WaitKind = (typeof WAIT_KINDS)[keyof typeof WAIT_KINDS];

/** The step a waiting run waits in, and for what. */
function waitOf(run: RunRecord, steps: readonly StepRecord[]): { step: string; kind: WaitKind } | null {
  if (run.status !== "WAITING") return null;
  const step = [...steps].reverse().find((s) => s.status in WAIT_KINDS);
  return step ? { step: step.name, kind: WAIT_KINDS[step.status as keyof typeof WAIT_KINDS] } : null;
}

/** What the run is doing, in words a model can pass on. */
function doing(run: RunRecord, wait: { step: string; kind: WaitKind } | null): string {
  if (run.status === "RUNNING") return "running";
  const until = run.wakeAt === null ? null : iso(run.wakeAt);
  const step = wait ? `step "${wait.step}"` : "a step";
  switch (wait?.kind) {
    case "sleep":
      return `sleeping in ${step}${until ? ` until ${until}` : ""}`;
    case "event":
      return `waiting in ${step} for an event from outside (such as a payment, a reply or another system's callback)${until ? `, at most until ${until}` : ""}`;
    case "approval":
      return `waiting for a person to approve ${step}. The approver decides through the link the actuator sent. Tell them; never approve it yourself`;
    case "input":
      return `waiting for a person to answer ${step}. They answer through the link the actuator sent. Tell them; never answer it yourself`;
    case "retry":
      return `waiting to retry ${step} after an error${until ? `; the next attempt is at ${until}` : ""}`;
    default:
      return "waiting (sleeping, or waiting for an event or a person)";
  }
}

const receiptOf = (run: RunRecord, wait: { step: string; kind: WaitKind } | null) => ({
  runId: run.runId,
  status: run.status,
  wakeAt: run.wakeAt === null ? null : iso(run.wakeAt),
  ...(wait ? { waitingFor: wait.kind, step: wait.step } : {}),
});

/** A run as a tool result. `justStarted`: answers the tool call itself, not a later actuate_get_run. */
function runResult(host: McpHost, run: RunRecord, justStarted: boolean): ToolCallResult {
  if (run.status === "COMPLETED") {
    const structured = host.tool.outputSchema ? record(run.output) : undefined;
    return { content: [{ type: "text", text: JSON.stringify(run.output) }], ...(structured ? { structuredContent: structured } : {}) };
  }
  if (run.status === "CANCELLED") {
    return toolError(`Run ${run.runId} cancelled: ${run.error?.message ?? ""}`.trim(), { code: "RUN_CANCELLED", retryable: false });
  }
  const steps = host.getRun(run.runId)?.steps ?? [];
  if (run.status === "FAILED") {
    const step = [...steps].reverse().find((s) => s.status === "FAILED")?.name;
    // A ToolError's code goes beside RUN_FAILED, never in its place: `code` is always one of Actuate's own.
    const { code, retryable, details } = (run.error ?? {}) as { code?: string; retryable?: boolean; details?: unknown };
    return toolError(`Run ${run.runId} failed: ${run.error?.message ?? ""}`.trim(), {
      code: "RUN_FAILED",
      retryable: code !== undefined && retryable === true,
      ...(step ? { step } : {}),
      ...(code !== undefined ? { tool: { code, ...(details === undefined || details === null ? {} : { details }) } } : {}),
    });
  }
  const wait = waitOf(run, steps);
  const next = justStarted ? `Call ${RUN_STATUS_TOOL} with this runId to get the result later.` : `Call again later: ${RUN_STATUS_TOOL} with this runId.`;
  const text = `Run ${run.runId} ${justStarted ? "started and is" : "is still"} ${doing(run, wait)}. ${next} ${JSON.stringify(receiptOf(run, wait))}`;
  return { content: [{ type: "text", text }] };
}

// ---------------------------------------------------------------- tasks

const POLL_MS = { running: 5_000, waiting: 60_000, max: 300_000 };

/**
 * A run as a task. The task ID is the run ID: a task has no state of its own. RUNNING and WAITING are `working`, a wait
 * for a person included (`input_required` would ask the agent to answer). A failed run is a `completed` task whose
 * result is a tool error, as the call itself would have answered; `failed` is for protocol errors. The runtime deletes
 * no runs, so `ttlMs` is null.
 */
function taskOf(host: McpHost, run: RunRecord, steps: readonly StepRecord[]): Record<string, unknown> {
  const wait = waitOf(run, steps);
  const base = {
    taskId: run.runId,
    createdAt: iso(run.createdAt),
    lastUpdatedAt: iso(run.updatedAt),
    ttlMs: null,
    _meta: { [TASK_RUN_META]: { ...receiptOf(run, wait), actuator: host.tool.name } },
  };
  if (run.status === "RUNNING" || run.status === "WAITING") {
    const timed = (wait?.kind === "sleep" || wait?.kind === "retry") && run.wakeAt !== null;
    const pollIntervalMs = run.status === "RUNNING" ? POLL_MS.running : timed ? Math.min(POLL_MS.max, Math.max(POLL_MS.running, run.wakeAt! - host.now())) : POLL_MS.waiting;
    return { ...base, status: "working", statusMessage: `Run ${run.runId} is ${doing(run, wait)}.`, pollIntervalMs };
  }
  if (run.status === "CANCELLED") return { ...base, status: "cancelled", statusMessage: `Run ${run.runId} cancelled.` };
  return {
    ...base,
    status: "completed",
    ...(run.status === "FAILED" ? { statusMessage: `Run ${run.runId} failed.` } : {}),
    result: modernResult(runResult(host, run, false)),
  };
}

function modernResult(result: { _meta?: Record<string, unknown>; [k: string]: unknown } | ToolCallResult, resultType = "complete", extra: Record<string, unknown> = {}) {
  return { ...result, resultType, ...extra, _meta: { ...result._meta, [META_SERVER_INFO]: SERVER_INFO } };
}

// ---------------------------------------------------------------- methods

type ToolsReply = { result: object } | { task: Record<string, unknown> } | { unknownTool: string } | null;

/** tools/list and tools/call, which both eras share. Null: some other method. */
async function toolsMethod(msg: JsonRpcRequest, host: McpHost, sessionId: string | undefined, wantsTask: boolean): Promise<ToolsReply> {
  // Self-hosted, an actuator may have any name; one that takes the status tool's own replaces it.
  const ownStatusTool = host.tool.name !== RUN_STATUS_TOOL;
  if (msg.method === "tools/list") return { result: { tools: [host.tool, ...(ownStatusTool ? [runStatusTool] : [])] } };
  if (msg.method !== "tools/call") return null;
  const name = String(msg.params?.name ?? "");
  const args = (msg.params?.arguments ?? {}) as Json;
  if (name === RUN_STATUS_TOOL && ownStatusTool) {
    const runId = record(args)?.runId;
    if (typeof runId !== "string" || !runId) {
      const issues = [{ path: "/runId", message: "is required (the runId a tool returned)" }];
      return { result: toolError("Invalid arguments: runId is required (the runId a tool returned)", { code: "INVALID_ARGUMENTS", retryable: false, issues }) };
    }
    const found = host.getRun(runId);
    return { result: found ? runResult(host, found.run, false) : toolError(`Run ${runId} not found.`, { code: "NOT_FOUND", retryable: false }) };
  }
  if (name !== host.tool.name) return { unknownTool: name };

  const meta = record(msg.params?._meta) ?? {};
  const own = IDEMPOTENCY_META_KEYS.map((k) => meta[k]).find((v): v is string => typeof v === "string" && v !== "");
  const started = await host.start(args, own ? { idempotencyKey: `mcp:key:${own}` } : sessionId ? { sessionKey: `mcp:${sessionId}:${String(msg.id)}` } : {});
  if ("issues" in started) {
    const text = started.issues.map((i) => `${i.path.slice(1) || "input"}: ${i.message}`).join("; ");
    return { result: toolError(`Invalid input: ${text}`, { code: "INVALID_ARGUMENTS", retryable: false, issues: started.issues }) };
  }
  const { run } = started;
  if (wantsTask && (run.status === "RUNNING" || run.status === "WAITING")) return { task: taskOf(host, run, host.getRun(run.runId)?.steps ?? []) };
  return { result: runResult(host, run, true) };
}

/**
 * One POST to the endpoint, in either era. `body` is the parsed JSON; `header` reads a request header,
 * case-insensitively.
 */
export async function handleMcpPost(body: unknown, header: (name: string) => string | undefined, host: McpHost): Promise<McpHttpResponse> {
  const msg = record(body) as JsonRpcRequest | undefined;
  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return { status: 400, body: rpcError(undefined, INVALID_REQUEST, "Invalid Request") };
  // Notifications: nothing to do, nothing to say.
  if (msg.id === undefined) return { status: 202, body: null };
  if (typeof msg.id !== "string" && !Number.isInteger(msg.id)) {
    return { status: 400, body: rpcError(null, INVALID_REQUEST, "Invalid Request: id must be a string or an integer") };
  }
  const meta = record(record(msg.params)?._meta) ?? {};
  const headerVersion = header("mcp-protocol-version");
  const version = meta[META_VERSION];
  // An unknown version in _meta is a newer client's: it gets the supported list. `initialize` always means legacy.
  const modern =
    msg.method !== "initialize" &&
    ((version !== undefined && !MCP_LEGACY_VERSIONS.includes(String(version))) || MCP_MODERN_VERSIONS.includes(headerVersion ?? ""));
  return modern ? modernRequest(msg, meta, header, host) : legacyRequest(msg, headerVersion, header("mcp-session-id"), host);
}

async function legacyRequest(msg: JsonRpcRequest, headerVersion: string | undefined, sessionId: string | undefined, host: McpHost): Promise<McpHttpResponse> {
  if (msg.method === "initialize") {
    const requested = String(msg.params?.protocolVersion ?? "");
    return {
      status: 200,
      sessionId: crypto.randomUUID(),
      body: rpcResult(msg.id, {
        protocolVersion: MCP_LEGACY_VERSIONS.includes(requested) ? requested : MCP_LEGACY_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      }),
    };
  }
  if (headerVersion !== undefined && !SUPPORTED_VERSIONS.includes(headerVersion)) {
    const data = { supported: SUPPORTED_VERSIONS, requested: headerVersion };
    return { status: 400, body: rpcError(msg.id, INVALID_REQUEST, `Unsupported MCP-Protocol-Version: ${headerVersion}`, data) };
  }
  const session = sessionId ? { sessionId } : {};
  if (msg.method === "ping") return { status: 200, body: rpcResult(msg.id, {}), ...session };
  const out = await toolsMethod(msg, host, sessionId, false);
  if (!out) return { status: 200, body: rpcError(msg.id, METHOD_NOT_FOUND, `Method not found: ${msg.method}`), ...session };
  if ("unknownTool" in out) return { status: 200, body: rpcError(msg.id, INVALID_PARAMS, `Unknown tool: ${out.unknownTool}`), ...session };
  return { status: 200, body: rpcResult(msg.id, "task" in out ? out.task : out.result), ...session };
}

/** Decode the `=?base64?...?=` form header values take when they aren't plain ASCII; null when it is malformed. */
function decodeHeader(value: string): string | null {
  const m = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value);
  if (!m) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(m[1]!), (ch) => ch.charCodeAt(0)));
  } catch {
    return null;
  }
}

async function modernRequest(msg: JsonRpcRequest, meta: Record<string, unknown>, header: (name: string) => string | undefined, host: McpHost): Promise<McpHttpResponse> {
  const { id, method } = msg;
  const bad = (code: number, message: string, data?: unknown, status: 400 | 404 = 400): McpHttpResponse => ({ status, body: rpcError(id, code, message, data) });
  const ok = (result: object): McpHttpResponse => ({ status: 200, body: rpcResult(id, result) });

  const version = meta[META_VERSION];
  if (typeof version !== "string") return bad(INVALID_PARAMS, `Missing _meta["${META_VERSION}"]`);
  // The headers must repeat the body, so whatever routes on them can be trusted.
  const mirrored = (name: string, expected: string, decode = false): McpHttpResponse | null => {
    const raw = header(name);
    if (raw === undefined) return bad(HEADER_MISMATCH, `Header mismatch: ${name} header is required for ${method}`);
    return (decode ? decodeHeader(raw) : raw) === expected ? null : bad(HEADER_MISMATCH, `Header mismatch: the ${name} header does not match the request body`);
  };
  const versionMismatch = mirrored("MCP-Protocol-Version", version);
  if (versionMismatch) return versionMismatch;
  if (!MCP_MODERN_VERSIONS.includes(version)) return bad(UNSUPPORTED_PROTOCOL_VERSION, "Unsupported protocol version", { supported: SUPPORTED_VERSIONS, requested: version });
  const capabilities = record(meta[META_CAPABILITIES]);
  if (!capabilities) return bad(INVALID_PARAMS, `Missing _meta["${META_CAPABILITIES}"]`);
  const mismatch = mirrored("Mcp-Method", method) ?? (method === "tools/call" ? mirrored("Mcp-Name", String(msg.params?.name ?? ""), true) : null);
  if (mismatch) return mismatch;

  if (method === "server/discover") {
    return ok(
      modernResult(
        { supportedVersions: SUPPORTED_VERSIONS, capabilities: { tools: {}, extensions: { [TASKS_EXTENSION]: {} } }, instructions: INSTRUCTIONS },
        "complete",
        { ttlMs: 3_600_000, cacheScope: "public" },
      ),
    );
  }

  const wantsTasks = record(record(capabilities.extensions)?.[TASKS_EXTENSION]) !== undefined;
  if (method === "tasks/get" || method === "tasks/update" || method === "tasks/cancel") {
    if (!wantsTasks) return bad(MISSING_REQUIRED_CLIENT_CAPABILITY, "Missing required client capability", { requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } });
    // Errors from here on go out with 200: a client that speaks both eras reads a bare 400 as "legacy server".
    const invalid = (message: string): McpHttpResponse => ({ status: 200, body: rpcError(id, INVALID_PARAMS, message) });
    const taskId = msg.params?.taskId;
    if (typeof taskId !== "string") return invalid("Invalid params: taskId must be a string");
    const wrongName = taskId === "" ? null : mirrored("Mcp-Name", taskId, true);
    if (wrongName) return wrongName;
    if (method === "tasks/update" && !record(msg.params?.inputResponses)) return invalid("Invalid params: inputResponses must be an object");
    const found = host.getRun(taskId);
    if (!found) return invalid("Failed to retrieve task: Task not found");
    if (method === "tasks/get") return ok(modernResult(taskOf(host, found.run, found.steps)));
    // tasks/update never applies anything (no task asks the client for input), and tasks/cancel only for a caller that
    // may cancel; both are acknowledged either way, as the extension requires.
    if (method === "tasks/cancel") host.cancel?.(taskId);
    return ok(modernResult({}));
  }

  // Stateless: only the client's own key recognises a retry (JSON-RPC ids repeat across processes).
  const out = await toolsMethod(msg, host, undefined, wantsTasks);
  if (!out) return bad(METHOD_NOT_FOUND, `Method not found: ${method}`, undefined, 404);
  if ("unknownTool" in out) return { status: 200, body: rpcError(id, INVALID_PARAMS, `Unknown tool: ${out.unknownTool}`) };
  if ("task" in out) return ok(modernResult(out.task, "task"));
  // The tool changes only with a deploy; under `actuate dev` that is every save, so clients may not cache it for long.
  return ok(modernResult(out.result as ToolCallResult, "complete", method === "tools/list" ? { ttlMs: 60_000, cacheScope: "private" } : {}));
}
