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

/** What the view knows of the tool's input schema: its top-level properties, in order, and whether it keeps other keys. */
export interface InputSchemaShape {
  properties: readonly string[];
  /** True when the schema keeps keys it doesn't declare (the run receives them); false when it drops or refuses them. */
  additional: boolean;
}

/** The input as the confirm page and the approvals queue show it. */
export interface ApprovalInputView {
  /** The declared keys (or every key, when the schema is unknown or keeps other keys), one per line. */
  text: string;
  /** Keys the schema doesn't declare and the run doesn't receive, rendered the same way; absent when there are none. */
  notInSchema?: string;
  /** Some value was shortened, or some keys or items were left out: the run's page has the whole input. */
  shortened: boolean;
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

const fmt = (n: number) => n.toLocaleString("en");
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

class Renderer {
  shortened = false;
  constructor(
    private readonly b: Readonly<Budget>,
    private readonly redact: (s: string) => string,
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

  scalar(v: unknown): string {
    if (typeof v === "number" || typeof v === "bigint") {
      const shown = this.redact(String(v));
      return shown === String(v) ? String(v) : jsonString(shown);
    }
    if (typeof v === "boolean" || v === null) return String(v);
    return "null";
  }

  value(v: unknown, room: number, depth: number): string {
    if (typeof v === "string") return this.str(v, room);
    if (Array.isArray(v)) return this.list(v, room, depth);
    if (isPlain(v)) return this.object(v, room, depth);
    return this.scalar(v);
  }

  private list(v: unknown[], room: number, depth: number): string {
    if (v.length === 0) return "[]";
    const count = `[${fmt(v.length)} ${v.length === 1 ? "item" : "items"}]`;
    if (depth >= this.b.depth || this.b.items === 0) return ((this.shortened = true), count);
    const shown = v.slice(0, this.b.items);
    const each = Math.max(12, Math.floor(room / shown.length) - 2);
    const parts = shown.map((item) => this.value(item, each, depth + 1));
    const more = v.length - shown.length;
    if (more > 0) parts.push(`… +${fmt(more)} more`);
    const out = `[${parts.join(", ")}]`;
    if (out.length <= room) return ((this.shortened ||= more > 0), out);
    this.shortened = true;
    return count;
  }

  private object(v: Record<string, unknown>, room: number, depth: number): string {
    const keys = Object.keys(v);
    if (keys.length === 0) return "{}";
    const count = `{${fmt(keys.length)} ${keys.length === 1 ? "key" : "keys"}}`;
    if (depth >= this.b.depth || this.b.items === 0) return ((this.shortened = true), count);
    const shown = keys.slice(0, this.b.items);
    const each = Math.max(12, Math.floor(room / shown.length) - 2);
    const parts = shown.map((k) => `${this.key(k)}: ${this.value(v[k], Math.max(8, each - Math.min(k.length + 4, this.b.key)), depth + 1)}`);
    const more = keys.length - shown.length;
    if (more > 0) parts.push(`… +${fmt(more)} more ${more === 1 ? "key" : "keys"}`);
    const out = `{${parts.join(", ")}}`;
    if (out.length <= room) return ((this.shortened ||= more > 0), out);
    this.shortened = true;
    return count;
  }

  key(k: string): string {
    return this.str(k, this.b.key);
  }

  /** Top-level keys, one per line, each value within its own budget. */
  lines(v: Record<string, unknown>, keys: readonly string[], limit: number): { text: string; shown: number } {
    const shown = keys.slice(0, Math.max(0, limit));
    const out = shown.map((k) => `  ${this.key(k)}: ${this.value(v[k], this.b.value, 0)}`);
    return { text: out.join(",\n"), shown: shown.length };
  }
}

function view(input: Json, b: Readonly<Budget>, redact: (s: string) => string, schema?: InputSchemaShape): ApprovalInputView {
  const r = new Renderer(b, redact);
  if (!isPlain(input)) return { text: r.value(input, b.value * 4, 0), shortened: r.shortened };
  const keys = Object.keys(input);
  const declared = schema ? schema.properties.filter((k) => Object.hasOwn(input, k)) : [];
  const others = schema ? keys.filter((k) => !schema.properties.includes(k)) : keys;
  // The schema keeps other keys: one list, declared first. It drops them: the others apart, under their own label.
  const apart = schema !== undefined && !schema.additional && others.length > 0;
  const main = apart ? declared : schema ? [...declared, ...others] : keys;
  const total = main.length + (apart ? others.length : 0);
  const first = r.lines(input, main, b.keys);
  const rest = apart ? r.lines(input, others, b.keys - first.shown) : { text: "", shown: 0 };
  const left = total - first.shown - rest.shown;
  if (left > 0) r.shortened = true;
  const more = left > 0 ? `\n  … +${fmt(left)} more ${left === 1 ? "key" : "keys"}` : "";
  const block = (body: string, tail: string) => (body ? `{\n${body}${tail}\n}` : tail ? `{${tail}\n}` : "{}");
  if (!apart) return { text: block(first.text, more), shortened: r.shortened };
  return {
    text: block(first.text, rest.shown ? "" : more),
    notInSchema: block(rest.text, rest.shown ? more : ""),
    shortened: r.shortened,
  };
}

/** The confirm page's and the approvals queue's view of `input` (pass a redactor: only what is shown is redacted). */
export function approvalInputView(input: Json, opts: { redact?: (s: string) => string; schema?: InputSchemaShape } = {}): ApprovalInputView {
  return view(input, APPROVAL_INPUT_PAGE_BUDGET, opts.redact ?? ((s) => s), opts.schema);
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
 * A notification's text (the message, then the links) with {@link INPUT_ON_PAGE_LINE} after it, for the default
 * `showInput: "page"`, when the result stays within {@link INPUT_ON_PAGE_MAX_TEXT}. Any other text is returned as is.
 */
export function withInputOnPageLine(text: string, showInput: ShowInputMode | undefined): string {
  if (showInput !== "page") return text;
  const out = `${text}\n\n${INPUT_ON_PAGE_LINE}`;
  return out.length <= INPUT_ON_PAGE_MAX_TEXT ? out : text;
}

/**
 * The {@link InputSchemaShape} of an input JSON Schema (as `z.toJSONSchema(input, { io: "input" })` gives it), or
 * undefined for a schema that isn't an object's. `additionalProperties` absent (zod's default object, which strips
 * other keys) or `false` (a strict object) means the run doesn't receive other keys; `{}` or `true` (a loose object)
 * means it does.
 */
export function inputSchemaShape(schema: unknown): InputSchemaShape | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const { properties, additionalProperties } = schema as { properties?: unknown; additionalProperties?: unknown };
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return undefined;
  return { properties: Object.keys(properties), additional: additionalProperties !== undefined && additionalProperties !== false };
}
