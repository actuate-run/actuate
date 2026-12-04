/**
 * The run's input as a person deciding a wait sees it. Never a prefix of the JSON, which a padded or reordered input
 * could use to push the field that matters out of view: a structural view, where every top-level key is on its own
 * line (up to a limit, then how many more), each value is shortened within its own budget, keys the input schema
 * declares come first in its order, and keys it doesn't declare are listed apart when the run never receives them.
 *
 * Every string and key is redacted on its own before it is shortened (a secret cut in half would no longer match),
 * cut where no surrogate pair is split, and rendered as a JSON string with control and invisible characters
 * (`\p{Cc}`, `\p{Cf}`, `\p{Zl}`, `\p{Zp}`, so C1 controls, zero-width characters, bidi overrides, U+2028 and U+2029
 * included) escaped as `\uXXXX`. Only what is shown is redacted and rendered, so a large input costs a parse, not a
 * walk of every value.
 */
import type { Json, ShowInput as ShowInputMode } from "@actuate/sdk";

/**
 * What the view knows of the tool's input schema. `properties` and `additional` describe the top level (for a union,
 * every branch's properties, and whether any branch keeps other keys). `json` is the JSON Schema it came from, with
 * `root` for `$ref`s: with it, the view applies the schema at every level it renders, and picks a union's branch by
 * its discriminator when the input names one. From {@link inputSchemaShape}.
 */
export interface InputSchemaShape {
  properties: readonly string[];
  /** True when the schema keeps keys it doesn't declare (the run receives them); false when it drops or refuses them. */
  additional: boolean;
  json?: unknown;
  root?: unknown;
}

/** The input as the confirm page and the approvals queue show it. */
export interface ApprovalInputView {
  /** The declared keys (or every key, when the schema is unknown or keeps other keys), one per line. */
  text: string;
  /** Keys the schema doesn't declare and the run doesn't receive, rendered the same way; absent when there are none. */
  notInSchema?: string;
  /** Some value was shortened, or some keys or items were left out: the run's page has the whole input. */
  shortened: boolean;
  /** Why the keys aren't checked against the schema, when the host said (a run on an earlier version). */
  note?: string;
}

interface Budget {
  /** Characters for one value's rendering. */
  value: number;
  /** Top-level keys shown before "… +N more keys". */
  keys: number;
  /** Characters of a key before it is shortened. */
  key: number;
  /** Entries of a nested array or object shown. */
  items: number;
  /** Nesting below the top level that is opened; deeper values are counted, not shown. */
  depth: number;
}

/** The confirm page and the approvals queue: generous, and still bounded (about 40 × 600 characters). */
export const APPROVAL_INPUT_PAGE_BUDGET: Readonly<Budget> = { value: 600, keys: 40, key: 80, items: 10, depth: 3 };
/** Longest input text a notification carries (`ApprovalPromptInput.text`). */
export const APPROVAL_INPUT_NOTIFY_CHARS = 1_000;
/** Notifications: tighter, tried from the first to the last until the text fits APPROVAL_INPUT_NOTIFY_CHARS. */
const NOTIFY_BUDGETS: ReadonlyArray<Readonly<Budget>> = [
  { value: 120, keys: 12, key: 40, items: 3, depth: 1 },
  { value: 48, keys: 12, key: 32, items: 2, depth: 1 },
  { value: 24, keys: 12, key: 24, items: 0, depth: 0 },
];
/** The structured copy of the input a notification may carry (`ApprovalPromptInput.value`): only when this small. */
export const APPROVAL_INPUT_VALUE_CHARS = 4_000;
/** The label of the keys the run doesn't receive. */
export const NOT_IN_SCHEMA_LABEL = "Not in the tool's schema (the run does not receive these):";
/** Before a nested object's undeclared keys: outside any quotes, so no input can write it. */
export const NOT_IN_SCHEMA_MARK = "/* not in the schema: */";
/** The line a notification carries instead of the input, with the default `showInput: "page"`. */
export const INPUT_ON_PAGE_LINE = "Open the link to see the input the tool was called with.";

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const hex = (n: number) => `\\u${n.toString(16).padStart(4, "0")}`;

/** `s` as a JSON string literal with control and invisible characters escaped as `\uXXXX`: still valid JSON. */
export function jsonString(s: string): string {
  return JSON.stringify(s).replace(INVISIBLE, (c) => {
    const cp = c.codePointAt(0)!;
    if (cp <= 0xffff) return hex(cp);
    const v = cp - 0x10000;
    return hex(0xd800 + (v >> 10)) + hex(0xdc00 + (v & 0x3ff));
  });
}

/** Escape control and invisible characters in an already-encoded JSON text (they only occur inside its strings). */
export function escapeInvisible(json: string): string {
  return json.replace(INVISIBLE, (c) => jsonString(c).slice(1, -1));
}

/** `text` cut to at most `max` characters, never between the two halves of a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  const last = text.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end);
}

/** The last `max` characters of `text`, never starting on the second half of a surrogate pair. */
function tailText(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  let start = text.length - max;
  const first = text.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start++;
  return text.slice(start);
}

const fmt = (n: number) => n.toLocaleString("en");
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
type SchemaNode = Record<string, unknown>;
const isNode = (v: unknown): v is SchemaNode => typeof v === "object" && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------- the schema, at every level

/** An object level of the schema, for a value: its declared keys in order, whether it keeps others, each key's schema. */
interface ObjectShape {
  properties: string[];
  additional: boolean;
  child(key: string): unknown;
}

/** Follow a local `$ref` ("#", "#/$defs/x", "#/definitions/x", any JSON pointer into the root). */
function deref(node: unknown, root: unknown): unknown {
  for (let i = 0; i < 16 && isNode(node) && typeof node.$ref === "string"; i++) {
    const ref = node.$ref as string;
    if (!ref.startsWith("#")) return undefined;
    let at: unknown = root;
    for (const part of ref.slice(1).split("/").filter(Boolean)) {
      const key = decodeURIComponent(part).replace(/~1/g, "/").replace(/~0/g, "~");
      at = isNode(at) ? at[key] : undefined;
    }
    node = at;
  }
  return node;
}

/** The branches of a union (`anyOf`/`oneOf`), flattened, without the `null` a `.nullable()` adds. */
function unionBranches(node: SchemaNode, root: unknown): unknown[] | null {
  const list = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null;
  if (!list) return null;
  const out: unknown[] = [];
  for (const raw of list) {
    const b = deref(raw, root);
    if (!isNode(b) || b.type === "null") continue;
    const nested = unionBranches(b, root);
    out.push(...(nested ?? [b]));
  }
  return out;
}

/** A property's single allowed value, when its schema fixes one (`const`, or a one-item `enum`): a discriminator. */
function fixedValue(prop: unknown, root: unknown): { value: unknown } | null {
  const p = deref(prop, root);
  if (!isNode(p)) return null;
  if ("const" in p) return { value: p.const };
  if (Array.isArray(p.enum) && p.enum.length === 1) return { value: p.enum[0] };
  return null;
}

function mergeShapes(shapes: ObjectShape[]): ObjectShape {
  const properties: string[] = [];
  for (const s of shapes) for (const k of s.properties) if (!properties.includes(k)) properties.push(k);
  return {
    properties,
    additional: shapes.some((s) => s.additional),
    child: (key) => {
      const nodes = shapes.filter((s) => s.properties.includes(key)).map((s) => s.child(key));
      return nodes.length === 1 ? nodes[0] : nodes.length ? { anyOf: nodes } : undefined;
    },
  };
}

/** The object shape of `node` for `value`, or undefined where the schema can't be resolved to objects. */
function objectShape(node: unknown, root: unknown, value: unknown, depth = 0): ObjectShape | undefined {
  if (depth > 16) return undefined;
  const n = deref(node, root);
  if (!isNode(n)) return undefined;
  const branches = unionBranches(n, root);
  if (branches) {
    let picked = branches.filter((b): b is SchemaNode => isNode(b) && isNode(b.properties));
    // A discriminator: a key every object branch fixes. When the input names a branch by it, that branch alone.
    if (isPlain(value) && picked.length > 1) {
      const first = picked[0]!;
      for (const key of Object.keys(first.properties as SchemaNode)) {
        const fixed = picked.map((b) => fixedValue((b.properties as SchemaNode)[key], root));
        if (fixed.some((f) => f === null) || !Object.hasOwn(value, key)) continue;
        const match = picked.filter((_, i) => JSON.stringify(fixed[i]!.value) === JSON.stringify(value[key]));
        if (match.length) {
          picked = match;
          break;
        }
      }
    }
    const shapes = (picked.length ? picked : branches).map((b) => objectShape(b, root, value, depth + 1)).filter((s): s is ObjectShape => s !== undefined);
    return shapes.length ? mergeShapes(shapes) : undefined;
  }
  if (Array.isArray(n.allOf)) {
    const shapes = n.allOf.map((b) => objectShape(b, root, value, depth + 1)).filter((s): s is ObjectShape => s !== undefined);
    return shapes.length ? mergeShapes(shapes) : undefined;
  }
  if (!isNode(n.properties)) return undefined;
  const props = n.properties as SchemaNode;
  return {
    properties: Object.keys(props),
    additional: n.additionalProperties !== undefined && n.additionalProperties !== false,
    child: (key) => (Object.hasOwn(props, key) ? props[key] : undefined),
  };
}

/** The schema of an array's items, or undefined. */
function itemsNode(node: unknown, root: unknown): unknown {
  const n = deref(node, root);
  if (!isNode(n)) return undefined;
  if (isNode(n.items)) return n.items;
  const branches = unionBranches(n, root);
  return branches?.map((b) => (isNode(b) && isNode(b.items) ? b.items : undefined)).find((x) => x !== undefined);
}

/** A level's keys: declared ones first in the schema's order, then the others as stored; `marked` when the run drops the others. */
function orderKeys(v: Record<string, unknown>, shape: ObjectShape | undefined): { declared: string[]; others: string[]; marked: boolean } {
  const keys = Object.keys(v);
  if (!shape) return { declared: [], others: keys, marked: false };
  const declared = shape.properties.filter((k) => Object.hasOwn(v, k));
  const others = keys.filter((k) => !shape.properties.includes(k));
  return { declared, others, marked: !shape.additional && others.length > 0 };
}

// ---------------------------------------------------------------- rendering

class Renderer {
  shortened = false;
  constructor(
    private readonly b: Readonly<Budget>,
    private readonly redact: (s: string) => string,
    private readonly root: unknown,
  ) {}

  /** A string within `room` characters: `"…"` and how many characters were left out when it doesn't fit. */
  str(raw: string, room: number): string {
    const s = this.redact(raw);
    const whole = jsonString(s);
    if (whole.length <= room) return whole;
    this.shortened = true;
    let n = Math.max(0, room - 24);
    let part = cutText(s, n);
    // Escaping can lengthen it: shrink until the rendering fits.
    while (n > 0 && jsonString(part).length + ` (+${fmt(s.length - part.length)} characters)`.length + 1 > room) {
      n = Math.floor(n * 0.8);
      part = cutText(s, n);
    }
    return `${jsonString(part).slice(0, -1)}…"(+${fmt(s.length - part.length)} characters)`;
  }

  /** A key within `room`: its start and its end (`"start"…"end"(+N characters)`), so keys that differ at the end differ. */
  private keyIn(raw: string, room: number): string {
    const s = this.redact(raw);
    const whole = jsonString(s);
    if (whole.length <= room) return whole;
    this.shortened = true;
    let n = Math.max(4, room - 24);
    for (;;) {
      const head = cutText(s, Math.ceil(n / 2));
      const tail = tailText(s, Math.floor(n / 2));
      const out = `${jsonString(head)}…${jsonString(tail)}(+${fmt(s.length - head.length - tail.length)} characters)`;
      if (out.length <= room || n <= 4) return out;
      n = Math.floor(n * 0.8);
    }
  }

  /** Sibling keys, each within the key budget, given more room where two would otherwise read the same. */
  keys(keys: readonly string[]): string[] {
    let room = this.b.key;
    let out = keys.map((k) => this.keyIn(k, room));
    for (let i = 0; i < 6 && new Set(out).size < out.length; i++) {
      room *= 2;
      const counts = new Map<string, number>();
      for (const k of out) counts.set(k, (counts.get(k) ?? 0) + 1);
      out = out.map((k, j) => (counts.get(k)! > 1 ? this.keyIn(keys[j]!, room) : k));
    }
    return out;
  }

  scalar(v: unknown): string {
    if (typeof v === "number" || typeof v === "bigint") {
      const shown = this.redact(String(v));
      return shown === String(v) ? String(v) : jsonString(shown);
    }
    if (typeof v === "boolean" || v === null) return String(v);
    return "null";
  }

  value(v: unknown, room: number, depth: number, node: unknown): string {
    if (typeof v === "string") return this.str(v, room);
    if (Array.isArray(v)) return this.list(v, room, depth, node);
    if (isPlain(v)) return this.object(v, room, depth, node);
    return this.scalar(v);
  }

  private list(v: unknown[], room: number, depth: number, node: unknown): string {
    if (v.length === 0) return "[]";
    const count = `[${fmt(v.length)} ${v.length === 1 ? "item" : "items"}]`;
    if (depth >= this.b.depth || this.b.items === 0) return ((this.shortened = true), count);
    const shown = v.slice(0, this.b.items);
    const each = Math.max(12, Math.floor(room / shown.length) - 2);
    const item = itemsNode(node, this.root);
    const parts = shown.map((x) => this.value(x, each, depth + 1, item));
    const more = v.length - shown.length;
    if (more > 0) parts.push(`… +${fmt(more)} more`);
    const out = `[${parts.join(", ")}]`;
    if (out.length <= room) return ((this.shortened ||= more > 0), out);
    this.shortened = true;
    return count;
  }

  /**
   * A nested object: declared keys first (in the schema's order), then the others after {@link NOT_IN_SCHEMA_MARK}
   * when the run drops them, so an undeclared sibling never takes a declared key's place. Too long: the declared keys
   * alone, with how many others there are; still too long, a count.
   */
  private object(v: Record<string, unknown>, room: number, depth: number, node: unknown): string {
    const all = Object.keys(v);
    if (all.length === 0) return "{}";
    const count = `{${fmt(all.length)} ${all.length === 1 ? "key" : "keys"}}`;
    if (depth >= this.b.depth || this.b.items === 0) return ((this.shortened = true), count);
    const shape = objectShape(node, this.root, v);
    const { declared, others, marked } = orderKeys(v, shape);
    const ordered = [...declared, ...others];
    const shown = ordered.slice(0, Math.max(this.b.items, Math.min(declared.length, this.b.items * 2)));
    const each = Math.max(12, Math.floor(room / shown.length) - 2);
    const names = this.keys(shown);
    const entry = (k: string, i: number) => `${names[i]}: ${this.value(v[k], Math.max(8, each - Math.min(names[i]!.length + 2, this.b.key)), depth + 1, shape?.child(k))}`;
    const declaredParts = shown.filter((k) => declared.includes(k)).map((k) => entry(k, shown.indexOf(k)));
    const otherShown = shown.filter((k) => !declared.includes(k));
    const otherParts = otherShown.map((k) => entry(k, shown.indexOf(k)));
    const hiddenDeclared = declared.length - declaredParts.length;
    const hiddenOthers = others.length - otherShown.length;
    const build = (withOthers: boolean) => {
      const parts = [...declaredParts];
      if (hiddenDeclared > 0) parts.push(`… +${fmt(hiddenDeclared)} more`);
      const restCount = withOthers ? hiddenOthers : others.length;
      const rest = withOthers ? [...otherParts] : [];
      if (restCount > 0) rest.push(`… +${fmt(restCount)} more`);
      if (rest.length) parts.push(marked ? `${NOT_IN_SCHEMA_MARK} ${rest.join(", ")}` : rest.join(", "));
      return `{${parts.join(", ")}}`;
    };
    const full = build(true);
    if (full.length <= room) return ((this.shortened ||= hiddenDeclared + hiddenOthers > 0), full);
    this.shortened = true;
    if (declaredParts.length) {
      const lean = build(false);
      if (lean.length <= room) return lean;
    }
    return count;
  }

  /** Top-level keys, one per line, each value within its own budget. */
  lines(v: Record<string, unknown>, keys: readonly string[], limit: number, shape: ObjectShape | undefined): { lines: string[]; shown: number } {
    const shown = keys.slice(0, Math.max(0, limit));
    const names = this.keys(shown);
    return { lines: shown.map((k, i) => `  ${names[i]}: ${this.value(v[k], this.b.value, 0, shape?.child(k))}`), shown: shown.length };
  }
}

/** The top-level shape for `input`: from the JSON Schema when the shape has it (unions resolved by the input), else its fields. */
function topShape(input: Record<string, unknown>, schema: InputSchemaShape | undefined): ObjectShape | undefined {
  if (!schema) return undefined;
  if (schema.json !== undefined) {
    const shape = objectShape(schema.json, schema.root ?? schema.json, input);
    if (shape) return shape;
  }
  const props = [...schema.properties];
  return { properties: props, additional: schema.additional, child: () => undefined };
}

const more = (n: number, label = "more") => `  … +${fmt(n)} ${label ? `${label} ` : ""}${n === 1 ? "key" : "keys"}`;
const block = (lines: string[]) => (lines.length ? `{\n${lines.join(",\n")}\n}` : "{}");

function view(input: Json, b: Readonly<Budget>, redact: (s: string) => string, schema?: InputSchemaShape): ApprovalInputView {
  const r = new Renderer(b, redact, schema?.root ?? schema?.json);
  const root = schema?.json;
  if (!isPlain(input)) return { text: r.value(input, b.value * 4, 0, root), shortened: r.shortened };
  const shape = topShape(input, schema);
  const { declared, others, marked } = orderKeys(input, shape);
  if (!marked) {
    const keys = [...declared, ...others];
    const first = r.lines(input, keys, b.keys, shape);
    const left = keys.length - first.shown;
    if (left > 0) r.shortened = true;
    return { text: block(left > 0 ? [...first.lines, more(left)] : first.lines), shortened: r.shortened };
  }
  // Keys the run never receives go apart; one line is kept for them, so they are at least counted.
  const first = r.lines(input, declared, b.keys - 1, shape);
  const rest = r.lines(input, others, b.keys - first.shown, undefined);
  const leftDeclared = declared.length - first.shown;
  const leftOthers = others.length - rest.shown;
  if (leftDeclared + leftOthers > 0) r.shortened = true;
  const main = leftDeclared > 0 ? [...first.lines, more(leftDeclared)] : first.lines;
  const apart = rest.shown ? (leftOthers > 0 ? [...rest.lines, more(leftOthers)] : rest.lines) : [more(leftOthers, "")];
  return { text: block(main), notInSchema: block(apart), shortened: r.shortened };
}

/** The input's top-level keys the schema doesn't declare and the run doesn't receive (a union resolved by the input). */
export function notInSchemaKeys(input: Json, schema: InputSchemaShape | undefined): string[] {
  if (!isPlain(input)) return [];
  const { others, marked } = orderKeys(input, topShape(input, schema));
  return marked ? others : [];
}

/** The confirm page's and the approvals queue's view of `input` (pass a redactor: only what is shown is redacted). */
export function approvalInputView(input: Json, opts: { redact?: (s: string) => string; schema?: InputSchemaShape; note?: string } = {}): ApprovalInputView {
  const v = view(input, APPROVAL_INPUT_PAGE_BUDGET, opts.redact ?? ((s) => s), opts.schema);
  return opts.note ? { ...v, note: opts.note } : v;
}

/**
 * The input as a notification carries it (`ApprovalPromptInput.text`), at most {@link APPROVAL_INPUT_NOTIFY_CHARS}
 * characters: the structural view with tighter budgets, the keys the run doesn't receive under their label. Null when
 * even the tightest view doesn't fit (too many long keys): say so and point to the link instead.
 */
export function approvalInputText(input: Json, opts: { redact?: (s: string) => string; schema?: InputSchemaShape } = {}): string | null {
  for (const b of NOTIFY_BUDGETS) {
    const v = view(input, b, opts.redact ?? ((s) => s), opts.schema);
    const text = v.notInSchema ? `${v.text}\n${NOT_IN_SCHEMA_LABEL}\n${v.notInSchema}` : v.text;
    if (text.length <= APPROVAL_INPUT_NOTIFY_CHARS) return text;
  }
  return null;
}

/** The note a notification carries when the input text doesn't fit what is left of its limit. */
export const INPUT_TOO_LONG_LINE = "Input: too long to show here; open the link to see it.";

/**
 * A plain-text message of at most `max` characters: the message, the links, then (with `showInput: "notify"`) the
 * input under "Input:", or (with `"page"`) {@link INPUT_ON_PAGE_LINE}. The links are never cut and come before the
 * input, so nothing from the input appears above them; the message is cut (with "…") to leave the input or the line
 * room, keeping at least its first 400 characters. An input that doesn't fit becomes {@link INPUT_TOO_LONG_LINE}.
 */
export function approvalMessageText(n: { message: string; links: string; inputText?: string | null; showInput?: ShowInputMode }, max: number): string {
  const room = max - n.links.length - 2;
  let tail = "";
  if (n.showInput === "notify") {
    const full = n.inputText ? `Input:\n${n.inputText}` : INPUT_TOO_LONG_LINE;
    const spare = room - Math.min(n.message.length, 400) - 2;
    tail = full.length <= spare ? full : INPUT_TOO_LONG_LINE.length <= spare ? INPUT_TOO_LONG_LINE : "";
  } else if (n.showInput === "page") {
    tail = INPUT_ON_PAGE_LINE.length <= room - Math.min(n.message.length, 400) - 2 ? INPUT_ON_PAGE_LINE : "";
  }
  const left = room - (tail ? tail.length + 2 : 0);
  const message = n.message.length > left ? `${cutText(n.message, Math.max(left - 1, 0))}…` : n.message;
  return [message, n.links, ...(tail ? [tail] : [])].join("\n\n");
}

/** The longest message the "open the link" line is added to: Discord's 2,000 characters, the smallest chat limit. */
export const INPUT_ON_PAGE_MAX_TEXT = 2_000;

/**
 * A notification's text (the message, then the links) with {@link INPUT_ON_PAGE_LINE} after it, for `showInput:
 * "page"` and `"notify"`, when the result stays within {@link INPUT_ON_PAGE_MAX_TEXT}. With `"notify"`, a provider that
 * renders `approval.input` (Telegram, Slack, Discord) puts the input in the line's place; every other provider (WhatsApp,
 * email, a custom webhook's `text`, Slack's text alone when it refuses the blocks) keeps the pointer to the link. Any
 * other text is returned as is.
 */
export function withInputOnPageLine(text: string, showInput: ShowInputMode | undefined): string {
  if (showInput !== "page" && showInput !== "notify") return text;
  const out = `${text}\n\n${INPUT_ON_PAGE_LINE}`;
  return out.length <= INPUT_ON_PAGE_MAX_TEXT ? out : text;
}

/**
 * The {@link InputSchemaShape} of an input JSON Schema (as `z.toJSONSchema(input, { io: "input" })` gives it), or
 * undefined when it doesn't resolve to objects. Unions (`anyOf`/`oneOf`, so `z.union`, `z.discriminatedUnion` and
 * `.nullable()`), intersections (`allOf`) and local `$ref`s are followed. `additionalProperties` absent (zod's default
 * object, which strips other keys) or `false` (a strict object) means the run doesn't receive other keys; `{}` or
 * `true` (a loose object) means it does; for a union, other keys are kept when any branch keeps them.
 */
export function inputSchemaShape(schema: unknown): InputSchemaShape | undefined {
  const shape = objectShape(schema, schema, undefined);
  return shape ? { properties: shape.properties, additional: shape.additional, json: schema, root: schema } : undefined;
}
