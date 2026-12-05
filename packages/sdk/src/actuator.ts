import type { z } from "zod";
import type { Duration } from "./duration.js";
import { ActuatorError } from "./errors.js";
import { CAPABILITIES, type Capability, type Clients } from "./providers.js";

/** Any JSON value. Step outputs, event payloads and run results must be serialisable to this. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json | undefined };

export type SqlValue = string | number | bigint | boolean | null | Uint8Array | ArrayBuffer;
export type Row = Record<string, SqlValue>;

/** One parameterised statement for {@link Db.batch} and {@link Db.commitWithStep}. Build one with {@link Db.statement}. */
export interface DbStatement {
  /** One statement with `?` placeholders. Transaction control (BEGIN, COMMIT, SAVEPOINT, ...) is refused. */
  sql: string;
  params?: readonly SqlValue[];
}

/**
 * The actuator's own SQLite database. Only parameterised statements are
 * exposed: there is deliberately no string-interpolated `exec`.
 */
export interface Db {
  /** Run one statement with `?` placeholders and return all rows. */
  query<T extends object = Row>(sql: string, params?: readonly SqlValue[]): Promise<T[]>;
  /** Like {@link Db.query} but returns the first row or `null`. */
  first<T extends object = Row>(sql: string, params?: readonly SqlValue[]): Promise<T | null>;
  /**
   * Tagged template. Interpolated values become bound parameters, never SQL:
   * `` await ctx.db.sql`SELECT * FROM bookings WHERE id = ${id}` ``
   */
  sql<T extends object = Row>(strings: TemplateStringsArray, ...values: SqlValue[]): Promise<T[]>;
  /**
   * Build a statement for {@link Db.batch} or {@link Db.commitWithStep} without running it. Tagged template:
   * interpolated values become bound parameters, as in {@link Db.sql}.
   */
  statement(strings: TemplateStringsArray, ...values: SqlValue[]): DbStatement;
  /**
   * Run several statements all-or-nothing, in one transaction: if any statement fails, none of them is
   * applied and the error says which one failed. Resolves to each statement's rows, in order
   * (`RETURNING` rows for writes; an empty array for writes without `RETURNING`).
   * Later statements see earlier ones' writes, but nothing outside the batch runs in between.
   *
   * A batch is atomic on its own, not with the step around it: if the step throws after the batch and is
   * retried, the batch runs again. For writes that should happen exactly once, together with the step's
   * result, use {@link Db.commitWithStep}.
   *
   * ```ts
   * await ctx.db.batch([
   *   ctx.db.statement`UPDATE stock SET qty = qty - ${qty} WHERE sku = ${sku}`,
   *   ctx.db.statement`INSERT INTO orders (id, sku, qty) VALUES (${orderId}, ${sku}, ${qty})`,
   * ]);
   * ```
   */
  batch<T extends object = Row>(statements: readonly DbStatement[]): Promise<T[][]>;
  /**
   * Queue statements to apply when the current step completes, in the same transaction that records the
   * step's result. Only inside `ctx.step.do`. If the step throws (or is retried), none of them is applied;
   * once the step has completed they are never applied again, even if the run is replayed. If one of them
   * fails, none is applied and the step attempt fails with that error (and retries if it can).
   *
   * They run after the step function returns, so the step cannot read their effects or rows: use
   * {@link Db.batch} for writes whose results you need.
   */
  commitWithStep(statements: readonly DbStatement[]): void;
  /**
   * Apply schema migrations in order. Each entry is applied exactly once per
   * actuator (tracked by index), so it is safe to call at the top of every run.
   * Never reorder or edit an entry that has shipped; append a new one.
   */
  migrate(statements: readonly string[]): Promise<void>;
}

export interface StepInfo {
  /**
   * Stable for this run and step (`<runId>:<step name>`), the same on every retry and replay.
   *
   * Provider calls made in the step that accept an idempotency key (`messaging.send`, `payment.createBill`,
   * `payment.refund`) get one derived from it when you pass none: `<this key>:<method>:<n>`, where `n` counts
   * that method's calls in this attempt of the step from 0 (in a step named "notify", the second
   * `send` gets `<runId>:notify:send:1`). So two sends in one step get different keys, and a retried step gives the same call the same key.
   * A key you pass yourself is used as is. The adapter forwards it where the provider's API deduplicates.
   */
  idempotencyKey: string;
  /** The host's clock when the step started, epoch ms. Prefer it to Date.now(): tests can control it. */
  now: number;
  /** 1 on the first try, 2 on the first retry, and so on. */
  attempt: number;
}

export interface StepOptions {
  /** How many times to retry after the first failure. Default 0. */
  retries?: number;
  /** Delay before the first retry; doubles on each further retry. Default "1 second". */
  backoff?: Duration;
}

export interface WaitForEventOptions {
  /** The event key to wait for, e.g. `payment.${bookingId}`. */
  event: string;
  /** Give up after this long and resolve to `null`. Default: wait forever (or the plan's longest wait). */
  timeout?: Duration;
  /** Give up at this moment instead (use one of `timeout` or `until`). An event cancels the wait early. */
  until?: Date | number;
}

/**
 * The `notify` value that sends approval and input links to the actuator's owner instead of through
 * `ctx.messaging`. Reserved: it is never passed to a messaging provider as a recipient.
 */
export const NOTIFY_OWNER = "owner";

/**
 * Who a `waitForApproval` or `waitForInput` notifies: a messaging recipient, `"owner"` (reserved, see
 * {@link NOTIFY_OWNER}), or a recipient on a named messaging channel.
 */
export type Notify = string | { to: string; channel?: string };

/**
 * Where a `waitForApproval` or `waitForInput` shows the run's input to the person deciding, beside the message.
 *
 * - `"page"` (the default): on the signed link's page, in the dashboard's approvals queue and on the run's page.
 *   Notifications (chat messages, a custom webhook, the owner's email and alert channel) don't carry it; they say to
 *   open the link to see it.
 * - `"notify"`: there, and also in the notification, shortened to fit and after the links. Choose it when approvers
 *   decide with chat buttons without opening the page. The input then goes wherever the notification goes.
 * - `false`: nowhere; the message alone.
 *
 * The input is what the tool was called with, after the input schema check: on the hosted platform, before zod
 * defaults and transforms (keys the schema doesn't declare are listed apart); self-hosted, as the input schema
 * parsed it. It is chosen by the caller (an agent, maybe steered by someone else): show it as data, not as
 * instructions.
 */
export type ShowInput = "page" | "notify" | false;

export interface WaitForInputOptions {
  /** The question shown on the form. */
  prompt: string;
  /**
   * Who gets the signed link: a chat ID, phone or email understood by the messaging provider, or `"owner"`.
   *
   * `"owner"` (reserved, never a default) sends the link to the actuator's owner the way `ctx.notifyOwner` does,
   * with no messaging provider needed: on the hosted platform, an email to the account, and the account's alert
   * channel when it is Telegram, Slack, Discord or email (never a custom webhook, so the link never reaches
   * another agent); self-hosted, the `notifyOwner` notifier given to `createRuntime`, else the worker's console;
   * under `actuate dev`, the terminal. When it can't go out (a daily cap reached), the step still waits, the
   * request is in the approval queue, and the run's log gets a warning.
   *
   * `{ to, channel }` picks the messaging channel that sends it when several are configured ("telegram",
   * "slack", "discord", ...; see `MessagingSendOptions.channel`), e.g. `{ to: "C0123", channel: "slack" }`.
   * Without `channel`, the default (first) channel sends. A channel that isn't configured is logged on the run
   * as a delivery error, and the step still waits. `"owner"` can't be given as `to`: use the string `"owner"`.
   */
  notify?: Notify;
  /** Pre-filled text, e.g. a draft to edit. */
  initial?: string;
  /** Longest answer accepted, characters. Default 4,000. */
  maxLength?: number;
  /** Give up after this long and resolve to `null`. Default "7 days". */
  timeout?: Duration;
  /**
   * Where the person deciding sees the run's input: the arguments the tool was called with, as the runtime stored
   * them (secret config values redacted; see {@link ShowInput}). Default `"page"`. The choice is stored with the request
   * when the wait starts.
   */
  showInput?: ShowInput;
}

export interface InputResult {
  text: string;
  /** ISO timestamp of the answer. */
  at: string;
  /** Who answered; see ApprovalResult.by (link answers are self-reported). */
  by?: string;
  via?: "link" | "dashboard" | "api";
}

export interface WaitForApprovalOptions {
  /** Shown to the approver. */
  message?: string;
  /**
   * Who gets the signed approve and reject links: a chat ID, phone or email understood by the messaging
   * provider, or `"owner"`.
   *
   * `"owner"` (reserved, never a default) sends the links to the actuator's owner the way `ctx.notifyOwner` does,
   * with no messaging provider needed: on the hosted platform, an email to the account, and the account's alert
   * channel when it is Telegram, Slack, Discord or email (never a custom webhook, so the links never reach
   * another agent); self-hosted, the `notifyOwner` notifier given to `createRuntime`, else the worker's console;
   * under `actuate dev`, the terminal. When they can't go out (a daily cap reached), the step still waits, the
   * approval is in the approval queue, and the run's log gets a warning.
   *
   * `{ to, channel }` picks the messaging channel that sends it when several are configured ("telegram",
   * "slack", "discord", ...; see `MessagingSendOptions.channel`), e.g. `{ to: "C0123", channel: "slack" }`.
   * Without `channel`, the default (first) channel sends. A channel that isn't configured is logged on the run
   * as a delivery error, and the step still waits. `"owner"` can't be given as `to`: use the string `"owner"`.
   *
   * Telegram, Slack and Discord can show Approve and Reject buttons on the message when their credentials allow
   * it; the links stay in the text too. A button decision comes back with `via: "chat"` and a verified `by`.
   */
  notify?: Notify;
  /** Give up after this long and resolve to `null`. Default "7 days". */
  timeout?: Duration;
  /**
   * Where the person deciding sees the run's input: the arguments the tool was called with, as the runtime stored
   * them (secret config values redacted; see {@link ShowInput}). Default `"page"`. The choice is stored with the request
   * when the wait starts.
   */
  showInput?: ShowInput;
}

export interface ApprovalResult {
  approved: boolean;
  /** ISO timestamp of the decision. */
  at: string;
  /** Optional note typed by the approver (on the approval page or in the dashboard). */
  note?: string;
  /**
   * Who decided. From the dashboard or API it is the signed-in account (email or
   * token name); from a signed link it is the name the person typed, if any (self-reported).
   * From a chat button (`via: "chat"`) it is verified by the chat provider: `<channel>:<user id>`, plus
   * ` (<display name>)` when the provider gives one, e.g. `telegram:123456789 (Alice)` or `slack:U0123ABCD (alice)`.
   * The user ID is checked by the provider's signature; the display name is whatever the person set in the chat app.
   */
  by?: string;
  /** Where the decision came from: a signed link, the dashboard, the API, or a chat button (Telegram, Slack, Discord). */
  via?: "link" | "dashboard" | "api" | "chat";
}

/**
 * Durable steps. `run` is replayed from the top after every pause, so
 * anything with a side effect (network, database writes, `Date.now()`) must
 * sit inside `step.do`.
 */
export interface Step {
  /** Run `fn` once per run. On replay the stored result is returned without calling `fn`. */
  do<T>(name: string, fn: (info: StepInfo) => T | Promise<T>): Promise<T>;
  do<T>(name: string, options: StepOptions, fn: (info: StepInfo) => T | Promise<T>): Promise<T>;
  /** Pause the run. Nothing runs, and nothing is billed, while it sleeps. */
  sleep(duration: Duration): Promise<void>;
  sleep(name: string, duration: Duration): Promise<void>;
  /** Pause until a point in time. */
  sleepUntil(name: string, until: Date | number): Promise<void>;
  /** Pause until an event with this key is posted, or the timeout passes (resolves to `null`). */
  waitForEvent<T = Json>(name: string, options: WaitForEventOptions): Promise<T | null>;
  /** Pause until a person clicks a signed approve or reject link, or the timeout passes (resolves to `null`). */
  waitForApproval(name: string, options?: WaitForApprovalOptions): Promise<ApprovalResult | null>;
  /**
   * Pause until a person answers through a signed link to a short text form, or the timeout passes
   * (resolves to `null`). For questions an agent can't answer: "What should we tell the customer?"
   */
  waitForInput(name: string, options: WaitForInputOptions): Promise<InputResult | null>;
}

export interface ToolHints {
  /** Only reads; never changes anything. */
  readOnly?: boolean;
  /** Calling twice with the same arguments has the same effect as calling once. */
  idempotent?: boolean;
  /** May delete or irreversibly change data. */
  destructive?: boolean;
  /** Talks to the outside world (messages, payments, other APIs). */
  openWorld?: boolean;
}

export interface Logger {
  info(message: string, data?: Json): void;
  warn(message: string, data?: Json): void;
  error(message: string, data?: Json): void;
}

export type TriggerKind = "webhook" | "cron" | "mcp" | "manual" | "api";

export interface Trigger {
  kind: TriggerKind;
  /** The cron expression, for cron triggers. */
  cron?: string;
  /**
   * The API token or MCP connection that started the run: its ID and name, never the token itself. Set only on the
   * hosted platform, for runs started with an API token or over MCP; absent for webhooks, cron and the open-source runtime.
   */
  agent?: { id: string; name: string };
}

/** Longest `ctx.notifyOwner` text, characters. */
export const NOTIFY_OWNER_MAX_TEXT = 4_000;
/** Longest `ctx.notifyOwner` subject, characters. */
export const NOTIFY_OWNER_MAX_SUBJECT = 200;

export interface NotifyOwnerOptions {
  /** Subject line: one line (no line breaks or other control characters), at most 200 characters. The hosted platform's default: `<actuator>: message from your actuator`. */
  subject?: string;
}

/** What became of a `ctx.notifyOwner` message. */
export interface NotifyOwnerResult {
  /** Whether the message went out. */
  sent: boolean;
  /** Why not, when it didn't: no notifier configured, a daily cap reached, ... */
  reason?: string;
}

/** One `ctx.notifyOwner` message, as the runtime hands it to an {@link OwnerNotifier}. */
export interface OwnerNotification {
  /** 1 to 4,000 characters. */
  text: string;
  /** At most 200 characters, one line (no control characters). */
  subject?: string;
  runId: string;
  actuator: string;
  /**
   * `<step idempotency key>:notifyOwner:<n>`, `n` counting this step attempt's `notifyOwner` calls from 0, as for
   * provider calls (see {@link StepInfo.idempotencyKey}): the same on every retry of the step, so a notifier
   * that deduplicates on it never sends one message twice.
   */
  idempotencyKey: string;
}

/**
 * Delivers `ctx.notifyOwner` messages: the hosted platform emails the account (and its alert channel);
 * `actuate dev` prints them. Return `{ sent: false, reason }` for a delivery limit (a daily cap) rather than
 * throwing: the runtime logs the reason and the step carries on. Throw only for a failure worth retrying the step for.
 */
export interface OwnerNotifier {
  notify(message: OwnerNotification): Promise<NotifyOwnerResult>;
}

export interface BaseContext {
  /** Unique per run. Reused across every replay of the run. */
  runId: string;
  actuator: string;
  trigger: Trigger;
  step: Step;
  db: Db;
  log: Logger;
  /**
   * Send the actuator's owner a short message: on the hosted platform, an email to the account (and the
   * account's alert channel, when one is set up); under `actuate dev`, a line in the terminal. For things a
   * person should hear about ("3 refunds are waiting longer than a day"), not for messaging customers
   * (use `ctx.messaging`). No capability to declare.
   *
   * Call it inside `ctx.step.do`, like provider calls: a retried step reuses the message's idempotency key,
   * so it is not sent twice. `text` is 1 to 4,000 characters and `subject` one line of at most 200; secret config
   * values in either are redacted. Resolves to `{ sent: false, reason }` instead of throwing when the
   * message can't go out: with no notifier (self-hosted without one), the message itself is written to the
   * run's log as an info line; when the notifier refuses it (a daily cap reached), the reason is logged as a warning.
   */
  notifyOwner(text: string, options?: NotifyOwnerOptions): Promise<NotifyOwnerResult>;
}

/** The context passed to `run`: base context, a client per declared capability, and optional ones that may be absent. */
export type Context<K extends Capability = never, P extends Capability = never> = BaseContext &
  Pick<Clients, K> &
  Partial<Pick<Clients, P>>;

export type AnySchema = z.ZodType;

export interface ActuatorDefinition<
  C extends AnySchema = AnySchema,
  I extends AnySchema = AnySchema,
  O = unknown,
  K extends Capability = Capability,
  P extends Capability = Capability,
> {
  /** Tool name: lowercase letters, digits and underscores, starting with a letter, at most 64 characters. */
  name: string;
  /** What the actuator does. Becomes the MCP tool description, so write it for a model. */
  description: string;
  /**
   * Operator settings, set once. Defaults are used for anything not configured. Wrap API keys, tokens and
   * passwords in {@link secret} (`apiKey: secret(z.string())`): their values are redacted from logs, errors
   * and run records, and the platform never shows them again once set.
   */
  config?: C;
  /** The payload of one run. Validated before any code runs. */
  input: I;
  /** Optional schema for the run's return value; published in the MCP tool and OpenAPI document. */
  output?: z.ZodType<O>;
  /** Capabilities this actuator uses. Undeclared capabilities are absent from `ctx`. */
  capabilities?: readonly K[];
  /**
   * Capabilities the actuator can do without, e.g. an alert channel. Present on
   * `ctx` (possibly `undefined`) and never required to deploy: `ctx.messaging?.send(...)`.
   */
  optionalCapabilities?: readonly P[];
  /** Domains the `http` capability may reach, e.g. ["api.github.com", "*.example.com"]. */
  http?: { allow: readonly string[] };
  /** Cron schedules. Each firing starts a run with an empty input `{}`. */
  cron?: readonly string[];
  /**
   * Hints for MCP clients about what calling this tool does (they shape how agents
   * and people approve tool calls). Defaults: not read-only, not idempotent (idempotent when
   * {@link ActuatorDefinition.idempotencyKey} is set, unless `idempotent` is `false`).
   */
  hints?: ToolHints;
  /**
   * Input fields that say which request a call is, e.g. `["orderId"]`. A call over MCP or the run API (`POST /run`)
   * without an idempotency key of its own gets one derived from these fields' values, so a retried tool call
   * returns the first call's run instead of starting a second one, even when the agent sends no key.
   *
   * Each name is a top-level, required field of the input schema whose type is a string, number, integer or
   * boolean (an enum or literal of those too). The key is `input:` plus the SHA-256 of the fields' values in this
   * order, as the caller sent them: zod defaults, coercion and transforms don't apply, so `"A-1"` and `"a-1"` are
   * different keys. It matches a run with the same values that is still running or waiting, or that completed in
   * the last 24 hours. A failed or cancelled run never matches, so the same call can be tried again. A call
   * whose input lacks one of the fields gets no derived key (the deploy checks require them, but self-hosted
   * runs and tests don't check).
   *
   * An idempotency key the caller sends (MCP `_meta["run.actuate/idempotencyKey"]`, the `Idempotency-Key`
   * header) takes its place and works as before: send a new one to force a new run. Cron runs and webhooks
   * never get a derived key. Declaring it also tells MCP clients the tool is idempotent (`idempotentHint`),
   * unless `hints.idempotent` is `false`.
   */
  idempotencyKey?: readonly string[];
  run(ctx: Context<K, P>, input: z.output<I>, config: z.output<C>): Promise<O> | O;
}

export interface Actuator<
  C extends AnySchema = AnySchema,
  I extends AnySchema = AnySchema,
  O = unknown,
  K extends Capability = Capability,
  P extends Capability = Capability,
> extends ActuatorDefinition<C, I, O, K, P> {
  readonly __actuate: 1;
}

const NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** Declare an actuator. The default export of an actuator file must be the result of this call. */
export function defineActuator<
  C extends AnySchema,
  I extends AnySchema,
  O,
  const K extends Capability = never,
  const P extends Capability = never,
>(definition: ActuatorDefinition<C, I, O, K, P>): Actuator<C, I, O, K, P> {
  if (!NAME_RE.test(definition.name)) {
    throw new ActuatorError(
      `Actuator name "${definition.name}" must match ${NAME_RE} (lowercase, digits, underscores; it becomes an MCP tool name).`,
    );
  }
  if (!definition.description?.trim()) throw new ActuatorError(`Actuator "${definition.name}" needs a description.`);
  for (const cap of [...(definition.capabilities ?? []), ...(definition.optionalCapabilities ?? [])]) {
    if (!CAPABILITIES.includes(cap)) throw new ActuatorError(`Unknown capability "${String(cap)}".`);
  }
  const both = (definition.optionalCapabilities ?? []).filter((c) => (definition.capabilities as readonly Capability[] | undefined)?.includes(c));
  if (both.length) throw new ActuatorError(`"${both.join('", "')}" is listed as both required and optional.`);
  if ((definition.optionalCapabilities as readonly Capability[] | undefined)?.includes("http")) {
    throw new ActuatorError(`"http" cannot be optional; declare it in capabilities with http.allow.`);
  }
  if (definition.capabilities?.includes("http" as K) && !definition.http?.allow?.length) {
    throw new ActuatorError(`Actuator "${definition.name}" declares "http" but no http.allow domains.`);
  }
  if (definition.idempotencyKey !== undefined) checkIdempotencyKey(definition.name, definition.input, definition.idempotencyKey);
  return Object.freeze({ ...definition, __actuate: 1 as const });
}

/** zod's internal definition of a schema: enough to read its shape without converting it to JSON Schema. */
type ZodDef = { type?: string; shape?: Record<string, { _zod?: { def?: ZodDef } }>; innerType?: { _zod?: { def?: ZodDef } }; in?: { _zod?: { def?: ZodDef } }; entries?: Record<string, unknown>; values?: unknown[] };
const defOf = (schema: unknown): ZodDef | undefined => (schema as { _zod?: { def?: ZodDef } } | undefined)?._zod?.def;

/** Wrappers whose input side is the schema they wrap (`optional`, `default` and the like; a pipe's input). */
function unwrap(def: ZodDef | undefined): ZodDef | undefined {
  for (let i = 0; def && i < 32; i++) {
    if (def.type === "optional" || def.type === "default" || def.type === "prefault" || def.type === "readonly" || def.type === "nonoptional") def = defOf(def.innerType);
    else if (def.type === "pipe") def = defOf(def.in);
    else return def;
  }
  return def;
}

const SCALAR_TYPES = new Set(["string", "number", "boolean", "template_literal"]);
const isScalarValue = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/** The checks on `idempotencyKey` that need only the schema. Required-ness is checked at deploy (`actuate check --platform`). */
function checkIdempotencyKey(name: string, input: unknown, fields: readonly string[]): void {
  const where = `Actuator "${name}": idempotencyKey`;
  if (typeof fields === "string") throw new ActuatorError(`${where} must be an array of input field names: idempotencyKey: ["${fields}"].`);
  if (!Array.isArray(fields) || fields.length === 0) throw new ActuatorError(`${where} lists no fields. List the input fields that identify a request, e.g. ["orderId"], or leave it out.`);
  const object = unwrap(defOf(input));
  if (object?.type !== "object" || !object.shape) throw new ActuatorError(`${where} needs an object input schema (z.object({ ... })).`);
  const seen = new Set<string>();
  for (const field of fields) {
    if (typeof field !== "string" || !Object.prototype.hasOwnProperty.call(object.shape, field)) {
      throw new ActuatorError(`${where}: "${String(field)}" is not a top-level field of the input schema.`);
    }
    if (seen.has(field)) throw new ActuatorError(`${where} lists "${field}" twice.`);
    seen.add(field);
    const def = unwrap(defOf(object.shape[field]));
    const type = def?.type ?? "unknown";
    const scalar =
      SCALAR_TYPES.has(type) ||
      (type === "enum" && Object.values(def?.entries ?? {}).every(isScalarValue)) ||
      (type === "literal" && (def?.values ?? []).length > 0 && (def?.values ?? []).every(isScalarValue));
    if (!scalar) throw new ActuatorError(`${where}: "${field}" must be a string, number, integer or boolean field (it is ${type === "unknown" ? "not one" : `${/^[aeiou]/.test(type) ? "an" : "a"} ${type}`}).`);
  }
}

export function isActuator(value: unknown): value is Actuator {
  return typeof value === "object" && value !== null && (value as { __actuate?: unknown }).__actuate === 1;
}
