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

/** Characters of compact input JSON an approval message shows at most (the runtime's `APPROVAL_INPUT_CHAT_CHARS`). */
export const APPROVAL_INPUT_CHAT_CHARS = 1_000;
/** Characters of input JSON a custom webhook's `approval.input` and `{{input}}` carry at most (the confirm page's limit). */
export const APPROVAL_INPUT_MAX_CHARS = 4_000;

/** `text` cut to at most `max` characters, never between the two halves of a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max);
  const last = text.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end);
}

/** Compact JSON of an approval's input (the host redacted it), "null" for anything that can't be encoded. */
export function inputJson(input: unknown): string {
  try {
    return JSON.stringify(input ?? null) ?? "null";
  } catch {
    return "null";
  }
}

/**
 * `text` (an approval or input notification, plain text, links included) with the run's input from
 * `approval.input` added before the line with the first link, or at the end when that line isn't found. The input is
 * cut to fit `maxLength` for the whole message and {@link APPROVAL_INPUT_CHAT_CHARS}, saying how much was left out
 * and to open the link; with no room even for that, the text is returned unchanged. The text itself, and so the
 * links, are never cut. `fence` puts the JSON in a code block, so a chat app that reads markdown (Slack, Discord)
 * renders nothing inside it: a link or mention in the input stays plain text.
 */
export function withApprovalInput(text: string, approval: { input?: unknown; approveUrl?: string; answerUrl?: string } | undefined, opts: { maxLength: number; fence?: boolean }): string {
  if (!approval || typeof approval !== "object" || approval.input === undefined) return text;
  const json = inputJson(approval.input);
  // A run of three backticks would close the code block early; a zero-width space between them keeps it shut.
  const body = (s: string) => (opts.fence ? s.replace(/`(?=`)/g, "`​") : s);
  const wrap = (s: string) => (opts.fence ? `Input:\n\`\`\`\n${s}\n\`\`\`` : `Input: ${s}`);
  // Two blank lines around the block at most (before and after it).
  const room = opts.maxLength - text.length - 4;
  let block = "";
  const whole = wrap(body(json));
  if (json.length <= APPROVAL_INPUT_CHAT_CHARS && whole.length <= room) {
    block = whole;
  } else {
    const tail = (left: number) => `… (${left.toLocaleString("en")} more characters: open the link to see all of it)`;
    const overhead = wrap("").length + (opts.fence ? 1 : 0) + tail(json.length).length;
    // Escaping can lengthen the JSON: cut, escape, and cut again by what the escaping added.
    let budget = Math.min(APPROVAL_INPUT_CHAT_CHARS, room - overhead);
    let part = cutText(json, budget);
    const grown = body(part).length - part.length;
    if (grown) part = cutText(json, (budget -= grown));
    if (budget >= 80) block = opts.fence ? `${wrap(body(part))}\n${tail(json.length - part.length)}` : `${wrap(part)}${tail(json.length - part.length)}`;
    else {
      const note = "Input: too long to show here; open the link to see it.";
      if (note.length <= room) block = note;
    }
  }
  if (!block) return text;
  const link = [approval.approveUrl, approval.answerUrl].find((u): u is string => typeof u === "string" && u.length > 0 && text.includes(u));
  if (!link) return `${text}\n\n${block}`;
  const lineStart = text.lastIndexOf("\n", text.indexOf(link)) + 1;
  const before = text.slice(0, lineStart).replace(/\n+$/, "");
  return before ? `${before}\n\n${block}\n\n${text.slice(lineStart)}` : `${block}\n\n${text}`;
}
