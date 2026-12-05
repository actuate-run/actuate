import { withoutInputOnPageLine } from "./contract.js";

/** Convert the small HTML subset `messaging.send` accepts into chat markup. */

const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

const decodeQuotes = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/** Slack mrkdwn: *bold*, _italic_, `code`, ```pre```, <url|text>. */
export function htmlToSlack(html: string): string {
  // Slack uses the same &amp; &lt; &gt; escapes as HTML, so those stay encoded.
  return decodeQuotes(
    html
      .replace(/<a\s[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, (_, url: string, text: string) => `<${url}|${text.replace(/<[^>]+>/g, "")}>`)
      .replace(/<\/?(b|strong)>/gi, "*")
      .replace(/<\/?(i|em)>/gi, "_")
      .replace(/<\/?pre>/gi, "```")
      .replace(/<\/?code>/gi, "`")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<(?!(https?:|mailto:)[^>]*\|)[^>]+>/gi, ""),
  );
}

/** Slack needs &, < and > escaped in plain text. */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Discord markdown: **bold**, *italic*, `code`, ```pre```, [text](url). */
export function htmlToDiscord(html: string): string {
  return decode(
    html
      .replace(/<a\s[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, (_, url: string, text: string) => `[${text.replace(/<[^>]+>/g, "")}](${url})`)
      .replace(/<\/?(b|strong)>/gi, "**")
      .replace(/<\/?(i|em)>/gi, "*")
      .replace(/<\/?pre>/gi, "```")
      .replace(/<\/?code>/gi, "`")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  );
}

// ---------------------------------------------------------------- the run's input on an approval message

/** Characters of input JSON the custom webhook's `approval.input.value` carries at most (the runtime sends it only up to this). */
export const APPROVAL_INPUT_VALUE_CHARS = 4_000;
/** What a message says when the input doesn't fit what is left of its limit. */
export const INPUT_TOO_LONG_LINE = "Input: too long to show here; open the link to see it.";

/** The input text of an approval notification (`approval.input.text`, rendered by the runtime), or null for none. */
export function promptInputText(approval: { input?: unknown } | undefined): string | null {
  const input = approval && typeof approval === "object" ? (approval.input as { text?: unknown } | undefined) : undefined;
  if (!input || typeof input !== "object" || typeof input.text !== "string") return null;
  // The runtime escapes control and invisible characters already; again here, for a host that didn't.
  return escapeInvisibleText(input.text);
}

const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** Control and invisible characters (bar line breaks) as `\uXXXX`, so nothing in the input hides or reorders text. */
export function escapeInvisibleText(text: string): string {
  return text.replace(INVISIBLE, (c) => {
    if (c === "\n") return c;
    const cp = c.codePointAt(0)!;
    const hex = (n: number) => `\\u${n.toString(16).padStart(4, "0")}`;
    if (cp <= 0xffff) return hex(cp);
    const v = cp - 0x10000;
    return hex(0xd800 + (v >> 10)) + hex(0xdc00 + (v & 0x3ff));
  });
}

/** Three backticks in a row would close a code block early: a zero-width space between them keeps it shut. */
export function fenceSafe(text: string): string {
  return text.replace(/`(?=`)/g, "`\u200b");
}

/**
 * `text` (an approval or input notification, plain text, links included) with the run's input after it: links first,
 * input last, so nothing the caller chose appears above the real links. `fence` puts it in a code block (Slack,
 * Discord), so nothing in it renders as a link, mention or markup. Returns where the input's text starts and how long
 * it is (UTF-16 units, as Telegram's entity offsets count), when it was added. When it doesn't fit `maxLength`,
 * {@link INPUT_TOO_LONG_LINE} instead, or the text unchanged when even that doesn't fit. The text is never cut.
 */
export function appendApprovalInput(
  text: string,
  approval: { input?: unknown } | undefined,
  opts: { maxLength: number; fence?: boolean },
): { text: string; input?: { offset: number; length: number } } {
  const shown = promptInputText(approval);
  if (shown === null) return { text };
  // The "open the link" line the notifier added stands in for the input: the input takes its place when it fits.
  const base = withoutInputOnPageLine(text);
  const room = opts.maxLength - base.length - 2;
  if (shown) {
    const body = opts.fence ? fenceSafe(shown) : shown;
    const head = opts.fence ? "Input:\n```\n" : "Input:\n";
    const block = `${head}${body}${opts.fence ? "\n```" : ""}`;
    if (block.length <= room) return { text: `${base}\n\n${block}`, input: { offset: base.length + 2 + head.length, length: body.length } };
  }
  if (base !== text) return { text };
  return INPUT_TOO_LONG_LINE.length <= room ? { text: `${base}\n\n${INPUT_TOO_LONG_LINE}` } : { text };
}

/**
 * Where the input's text starts in a notification (after "\n\nInput:\n", and a code fence when there is one), or
 * null when it has none. The input block is always last, so the last marker is the runtime's: the input's own text
 * can't hold a raw line break followed by "Input:" (its strings are JSON-escaped).
 */
export function inputBlockStart(text: string): number | null {
  const at = text.lastIndexOf("\n\nInput:\n");
  if (at < 0) return null;
  const start = at + "\n\nInput:\n".length;
  return text.startsWith("```\n", start) ? start + 4 : start;
}
