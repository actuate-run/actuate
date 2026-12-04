/**
 * The run's input as a person deciding a wait sees it: on the signed link's page and in the approvals queue
 * (pretty-printed, at most {@link APPROVAL_INPUT_MAX_CHARS}), and in chat and owner messages (compact, at most
 * {@link APPROVAL_INPUT_CHAT_CHARS}, within the room the message has left). Always cut after redaction, never
 * through a surrogate pair.
 */
import type { Json } from "@actuate/sdk";

/** Characters of pretty-printed input JSON the confirm page and the approvals queue show. */
export const APPROVAL_INPUT_MAX_CHARS = 4_000;
/** Characters of compact input JSON a chat or owner message shows at most. */
export const APPROVAL_INPUT_CHAT_CHARS = 1_000;

/** The input as text, and how many characters were left out (0 when it is whole). */
export interface ApprovalInputView {
  text: string;
  omitted: number;
}

/** `text` cut to at most `max` characters, never between the two halves of a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  const last = text.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end--; // a high surrogate whose pair is past the cut
  return text.slice(0, end);
}

function encode(input: Json, pretty: boolean): string {
  try {
    return JSON.stringify(input ?? null, null, pretty ? 2 : undefined) ?? "null";
  } catch {
    return "null";
  }
}

/** Pretty-printed input JSON cut to `max` characters, for the confirm page and the approvals queue. Pass redacted input. */
export function approvalInputView(input: Json, max = APPROVAL_INPUT_MAX_CHARS): ApprovalInputView {
  const json = encode(input, true);
  const text = cutText(json, max);
  return { text, omitted: json.length - text.length };
}

const fmt = (n: number) => n.toLocaleString("en");

/**
 * The input as lines of a plain-text message: `Input:` and the compact JSON, at most `max` characters of it and
 * `room` characters in all. Cut short, it ends with how much is left out and where to see it; when even that doesn't
 * fit, a line saying it isn't shown; when not even that fits, "". Pass redacted input.
 */
export function approvalInputLines(input: Json, room: number, max = APPROVAL_INPUT_CHAT_CHARS): string {
  const json = encode(input, false);
  const head = "Input: ";
  if (json.length <= max && head.length + json.length <= room) return head + json;
  const tail = (left: number) => `… (${fmt(left)} more characters: open the link to see all of it)`;
  const budget = Math.min(max, room - head.length - tail(json.length).length);
  if (budget >= 80) {
    const part = cutText(json, budget);
    return head + part + tail(json.length - part.length);
  }
  const note = "Input: too long to show here; open the link to see it.";
  return note.length <= room ? note : "";
}

/** Characters of the message kept, when there is less room, before the input gets any. */
const MESSAGE_RESERVE = 400;

/**
 * A plain-text approval message of at most `max` characters: the message, the input (when given), then the links.
 * The links are never cut. The input gets up to {@link APPROVAL_INPUT_CHAT_CHARS} characters but leaves the message
 * at least its first 400; the message is cut (with "…") to fit what is left.
 */
export function approvalMessageText(n: { message: string; links: string; input?: Json }, max: number): string {
  const room = max - n.links.length - 2;
  let block = "";
  if (n.input !== undefined) block = approvalInputLines(n.input, room - Math.min(n.message.length, MESSAGE_RESERVE) - 2);
  const left = room - (block ? block.length + 2 : 0);
  const message = n.message.length > left ? `${cutText(n.message, Math.max(left - 1, 0))}…` : n.message;
  return [message, ...(block ? [block] : []), n.links].join("\n\n");
}
