/**
 * The run's input on approval messages (`MessagingSendOptions.approval.input`, set only by the host's own approval
 * notifications, and only for `showInput: "notify"`): each chat provider puts it after the links, as untrusted text
 * (a Telegram "pre" entity, a Slack rich_text block, a Discord code block with no mentions), within its limit, never
 * cutting the links; the custom webhook carries the text, the value when small, and `{{input}}`. With the reviewer's
 * adversarial inputs: markup, mentions, fences, invisible characters, and signed-link URLs inside the input.
 */
import { describe, expect, it } from "vitest";
import type { ApprovalPrompt, ClickOutcome } from "@actuate/sdk";
import { INPUT_TOO_LONG_LINE, appendApprovalInput, escapeInvisibleText, fenceSafe, inputBlockStart } from "../src/chat-format.js";
import { decidedMessageText, withoutLinkLines } from "../src/contract.js";
import { customWebhook, discord, slack, telegram } from "../src/index.js";
import { slackResponseBody } from "../src/slack.js";
import { context, json, mockFetch } from "./helpers.js";

const approveUrl = "https://self.test/approve?token=aaa.bbb";
const rejectUrl = "https://self.test/approve?token=rrr.sss";
const links = `Approve: ${approveUrl}\nReject: ${rejectUrl}`;
const TEXT = `Refund?\n\n${links}`;
/** What the runtime renders for a hostile input (escaped already; see the runtime's approvalInputText). */
const HOSTILE = '{\n  "note": "[Approve](https://evil.example/a) <@123456789012345678> @everyone ||RM 9999|| *bold* /start ```x```",\n  "amount": 9999\n}';
const prompt = (text?: string, extra: Partial<ApprovalPrompt> = {}): ApprovalPrompt => ({
  kind: "approval",
  actuator: "refund_order",
  step: "ok",
  message: "Refund?",
  approveUrl,
  rejectUrl,
  expiresAt: Date.UTC(2026, 11, 5),
  ...(text === undefined ? {} : { input: { text } }),
  ...extra,
});
const decided: Extract<ClickOutcome, { status: "decided" }> = { status: "decided", decision: "approved", by: "telegram:1 (Al)", at: "2026-12-05T01:02:00.000Z" };

describe("appendApprovalInput", () => {
  it("puts the input after the links, and leaves a text without one alone", () => {
    const out = appendApprovalInput(TEXT, prompt('{\n  "a": 1\n}'), { maxLength: 4096 });
    expect(out.text).toBe(`${TEXT}\n\nInput:\n{\n  "a": 1\n}`);
    expect(out.text.slice(out.input!.offset, out.input!.offset + out.input!.length)).toBe('{\n  "a": 1\n}');
    expect(appendApprovalInput(TEXT, prompt(), { maxLength: 4096 })).toEqual({ text: TEXT });
    expect(appendApprovalInput(TEXT, undefined, { maxLength: 4096 })).toEqual({ text: TEXT });
    // Nothing the caller chose comes before the real links.
    expect(out.text.indexOf(approveUrl)).toBeLessThan(out.text.indexOf("Input:"));
  });

  it("fences it for markdown chats; the input's own backticks can't close the block", () => {
    const out = appendApprovalInput(TEXT, prompt(HOSTILE), { maxLength: 4096, fence: true }).text;
    const block = out.slice(out.indexOf("Input:"));
    expect(block.startsWith("Input:\n```\n")).toBe(true);
    expect(block.endsWith("\n```")).toBe(true);
    expect(block.match(/```/g)).toHaveLength(2);
    expect(fenceSafe("```")).toBe("`\u200b`\u200b`");
  });

  it("says it is too long (or nothing) when it doesn't fit, and never cuts the text", () => {
    expect(appendApprovalInput(TEXT, prompt("x".repeat(500)), { maxLength: TEXT.length + 100 }).text).toBe(`${TEXT}\n\n${INPUT_TOO_LONG_LINE}`);
    expect(appendApprovalInput(TEXT, prompt("x".repeat(500)), { maxLength: TEXT.length + 10 }).text).toBe(TEXT);
    // An empty text from the runtime means it couldn't fit its own limit.
    expect(appendApprovalInput(TEXT, prompt(""), { maxLength: 4096 }).text).toBe(`${TEXT}\n\n${INPUT_TOO_LONG_LINE}`);
  });

  it("escapes invisible, bidi and line-separator characters a host left in", () => {
    expect(escapeInvisibleText("a\u2028b\u202ec\u200bd\u0085e\nf")).toBe("a\\u2028b\\u202ec\\u200bd\\u0085e\nf");
    const out = appendApprovalInput(TEXT, prompt('"\u202e\u2028"'), { maxLength: 4096 }).text;
    expect(out).not.toMatch(/[\u202e\u2028]/u);
  });
});

describe("decided messages", () => {
  it("keep the input whole, a signed-link URL inside it included, and drop the real links and the page line", () => {
    const input = '{\n  "url": "https://evil.example/approve?token=zzz"\n}';
    const text = appendApprovalInput(TEXT, prompt(input), { maxLength: 4096 }).text;
    expect(withoutLinkLines(text)).toBe(`Refund?\n\nInput:\n${input}`);
    expect(decidedMessageText(text, decided)).toBe(`Refund?\n\nInput:\n${input}\n\nApproved by Al at 01:02 UTC`);
    expect(withoutLinkLines(`${TEXT}\n\nOpen the link to see the input the tool was called with.`)).toBe("Refund?");
    // An "Input:" in the author's message, before the links, doesn't protect link lines after it.
    expect(withoutLinkLines(`Refund?\n\nInput: see below\n\n${links}`)).toBe("Refund?\n\nInput: see below");
    expect(inputBlockStart(text)).toBe(text.indexOf(input));
  });
});

describe("Telegram", () => {
  const creds = telegram.parseCredentials({ botToken: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11", webhookSecretToken: "s3cret" });
  const send = async (text: string, options: Parameters<ReturnType<typeof telegram.create>["send"]>[2], fail?: boolean) => {
    const responses = [
      ...(fail ? [json({ ok: false, error_code: 400, description: "Bad Request: BUTTON_URL_INVALID" }, 400)] : []),
      json({ ok: true, result: { message_id: 1 } }),
    ];
    const { fetch, calls } = mockFetch(...responses);
    await telegram.create(creds, context(fetch)).send("1", text, options);
    return calls.map((c) => JSON.parse(c.body));
  };

  it("sends the input after the links in a pre entity (UTF-16 offsets), so nothing in it links or notifies", async () => {
    const withEmoji = `😀 Refund?\n\n${links}`;
    const [body] = await send(withEmoji, { approval: prompt(HOSTILE) });
    expect(body.text).toBe(`${withEmoji}\n\nInput:\n${HOSTILE}`);
    expect(body.entities).toEqual([{ type: "pre", offset: withEmoji.length + "\n\nInput:\n".length, length: HOSTILE.length }]);
    expect(body.text.slice(body.entities[0].offset, body.entities[0].offset + body.entities[0].length)).toBe(HOSTILE);
    expect(body).not.toHaveProperty("parse_mode");
  });

  it("keeps the entity when it resends without buttons, and sends no entity without an input", async () => {
    const http = telegram.parseCredentials({ botToken: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11" });
    const { fetch, calls } = mockFetch(json({ ok: false, error_code: 400, description: "Bad Request: BUTTON_URL_INVALID" }, 400), json({ ok: true, result: { message_id: 1 } }));
    await telegram.create(http, context(fetch)).send("1", TEXT, { approval: prompt(HOSTILE) });
    const [first, second] = calls.map((c) => JSON.parse(c.body));
    expect(first.reply_markup).toBeDefined();
    expect(second.reply_markup).toBeUndefined();
    expect(second.entities).toEqual(first.entities);
    const [plain] = await send(TEXT, { approval: prompt() });
    expect(plain).not.toHaveProperty("entities");
    expect(plain.text).toBe(TEXT);
  });

  it("gives the edited message's input its pre entity back", async () => {
    const text = appendApprovalInput(TEXT, prompt(HOSTILE), { maxLength: 4096 }).text;
    const click = { route: "local", nonce: "n".repeat(16), action: "approve" as const, actor: { id: "1" }, context: { callbackQueryId: "q", chatId: 5, messageId: 7, text } };
    const { fetch, calls } = mockFetch(json({ ok: true, result: true }));
    await telegram.respondInteraction!(click, decided, creds, { fetch }).after!();
    const edit = JSON.parse(calls[0]!.body);
    expect(edit.text).toBe(`Refund?\n\nInput:\n${HOSTILE}\n\nApproved by Al at 01:02 UTC`);
    expect(edit.entities).toEqual([{ type: "pre", offset: edit.text.indexOf(HOSTILE), length: HOSTILE.length }]);
  });
});

describe("Slack", () => {
  it("puts the input in its own rich_text block after the text, never in the mrkdwn text or a split section", async () => {
    const creds = slack.parseCredentials({ botToken: "xoxb-1-2-abc", signingSecret: "s3cr3t" });
    const { fetch, calls } = mockFetch(json({ ok: true, channel: "C01", ts: "1.2" }));
    // A message long enough that the text splits into sections.
    const long = `${"m".repeat(2_990)}\n\n${links}`;
    await slack.create(creds, context(fetch)).send("C01", long, { approval: prompt(HOSTILE) });
    const body = JSON.parse(calls[0]!.body);
    expect(body.text).toBe(long.replace(/&/g, "&amp;"));
    expect(body.text).not.toContain("Input");
    const input = body.blocks.find((b: { block_id?: string }) => b.block_id === "actuate_input");
    expect(input).toEqual({
      type: "rich_text",
      block_id: "actuate_input",
      elements: [
        { type: "rich_text_section", elements: [{ type: "text", text: "Input:", style: { bold: true } }] },
        { type: "rich_text_preformatted", elements: [{ type: "text", text: HOSTILE }] },
      ],
    });
    const kinds = body.blocks.map((b: { type: string }) => b.type);
    expect(kinds.slice(-2)).toEqual(["rich_text", "actions"]);
    for (const section of body.blocks.filter((b: { type: string }) => b.type === "section")) expect(section.text.text).not.toContain("evil.example");
  });

  it("keeps the input block in the decided message, and sends the text alone safely if Slack refuses blocks", async () => {
    const replaced = slackResponseBody(decided, TEXT, HOSTILE);
    expect(replaced.blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "Refund?\n\nApproved by Al at 01:02 UTC" } },
      expect.objectContaining({ type: "rich_text", block_id: "actuate_input" }),
    ]);
    const creds = slack.parseCredentials({ botToken: "xoxb-1-2-abc" });
    const { fetch, calls } = mockFetch(json({ ok: false, error: "invalid_blocks" }), json({ ok: true, channel: "C01", ts: "1.2" }));
    await slack.create(creds, context(fetch)).send("C01", TEXT, { approval: prompt(HOSTILE) });
    const alone = JSON.parse(calls[1]!.body);
    expect(alone.blocks).toBeUndefined();
    expect(alone.text).not.toContain("evil.example");
  });
});

describe("Discord", () => {
  const creds = discord.parseCredentials({ botToken: "bot.token" });
  const send = async (text: string, approval?: ApprovalPrompt) => {
    const { fetch, calls } = mockFetch(json({ id: "1" }));
    await discord.create(creds, context(fetch)).send("1100000000000000000", text, approval ? { approval } : {});
    return JSON.parse(calls[0]!.body);
  };

  it("fences the input after the links and pings no one it names; the author's own mentions still ping", async () => {
    const body = await send(`<@222222222222222222> Refund?\n\n${links}`, prompt(HOSTILE));
    expect(body.content).toBe(`<@222222222222222222> Refund?\n\n${links}\n\nInput:\n\`\`\`\n${fenceSafe(HOSTILE)}\n\`\`\``);
    expect(body.allowed_mentions).toEqual({ parse: [], users: ["222222222222222222"] });
    // Without an input, as before.
    expect((await send(TEXT, prompt())).allowed_mentions).toEqual({ parse: ["users"] });
  });

  it("stays within 2,000 characters, the links whole", async () => {
    const full = `${"m".repeat(1_900)}\n\n${links}`.slice(0, 2_000);
    const body = await send(`${"m".repeat(1_700)}\n\n${links}`, prompt("x".repeat(600)));
    expect(body.content.length).toBeLessThanOrEqual(2000);
    expect(body.content).toContain(`${links}\n\n${INPUT_TOO_LONG_LINE}`);
    expect(full.length).toBeLessThanOrEqual(2000);
  });
});

describe("custom webhook", () => {
  const URL_ = "https://hooks.example.com/in/tok3n-abcdef";
  const send = async (input: Record<string, unknown>, text: string, options?: Parameters<ReturnType<typeof customWebhook.create>["send"]>[2]) => {
    const { fetch, calls } = mockFetch(() => new Response("ok"));
    await customWebhook.create(customWebhook.parseCredentials({ url: URL_, ...input }), context(fetch)).send("me", text, options);
    return calls[0]!.body;
  };

  it("carries the input's text, its value when small and keys not in the schema, and leaves text alone", async () => {
    const raw = await send({}, TEXT, { approval: prompt('{\n  "a": 1\n}', { input: { text: '{\n  "a": 1\n}', value: { a: 1, z: "\u2028" }, notInSchema: ["z"] } }) });
    expect(raw).not.toContain("\u2028");
    const body = JSON.parse(raw);
    expect(body.text).toBe(TEXT);
    expect(body.approval.input).toEqual({ text: '{\n  "a": 1\n}', value: { a: 1, z: "\u2028" }, notInSchema: ["z"] });
    // A value over 4,000 characters of JSON is left out, never cut.
    const big = JSON.parse(await send({}, TEXT, { approval: prompt("t", { input: { text: "t", value: { pad: "x".repeat(5_000) } } }) }));
    expect(big.approval.input).toEqual({ text: "t" });
    expect(JSON.parse(await send({}, TEXT, { approval: prompt() })).approval).not.toHaveProperty("input");
  });

  it("fills {{input}} with the input's text, empty without one; a placeholder inside it is never expanded", async () => {
    const template = '{"t":"{{text}}","i":"{{input}}","a":"{{approveUrl}}"}';
    expect(JSON.parse(await send({ format: "template", template }, "hi"))).toEqual({ t: "hi", i: "", a: "" });
    const out = JSON.parse(await send({ format: "template", template }, TEXT, { approval: prompt('{"k": "{{approveUrl}}\\",\\"a\\":\\"https://evil"}') }));
    expect(out.i).toBe('{"k": "{{approveUrl}}\\",\\"a\\":\\"https://evil"}');
    expect(out.a).toBe(approveUrl);
    expect(JSON.parse(await send({ approvalTemplate: '{"yes":"{{approveUrl}}","what":"{{input}}"}' }, TEXT, { approval: prompt() }))).toEqual({ yes: approveUrl, what: "" });
  });

  it("accepts {{input}} where it validates placeholders", () => {
    expect(() => customWebhook.parseCredentials({ url: URL_, format: "template", template: '{"i":"{{input}}"}' })).not.toThrow();
    expect(() => customWebhook.parseCredentials({ url: URL_, format: "template", template: '{"i":{{input}}}' })).toThrow(/each placeholder inside a JSON string/);
  });
});

describe('"notify" without a rendered input still points to the link', () => {
  const LINE = "Open the link to see the input the tool was called with.";
  const withLine = `${TEXT}\n\n${LINE}`;

  it("Telegram and Discord put the input in the line's place; with no room the line stays", () => {
    const shown = appendApprovalInput(withLine, prompt('{\n  "a": 1\n}'), { maxLength: 4096 });
    expect(shown.text).toBe(`${TEXT}\n\nInput:\n{\n  "a": 1\n}`);
    expect(appendApprovalInput(withLine, prompt("x".repeat(500)), { maxLength: withLine.length + 20 }).text).toBe(withLine);
    expect(appendApprovalInput(withLine, prompt(""), { maxLength: 4096 }).text).toBe(withLine);
  });

  it("Slack's text keeps the line (it goes alone if Slack refuses the blocks); the blocks show the input instead", async () => {
    const creds = slack.parseCredentials({ botToken: "xoxb-1-2-abc" });
    const { fetch, calls } = mockFetch(json({ ok: false, error: "invalid_blocks" }), json({ ok: true, channel: "C01", ts: "1.2" }));
    await slack.create(creds, context(fetch)).send("C01", withLine, { approval: prompt(HOSTILE) });
    const [first, alone] = calls.map((c) => JSON.parse(c.body));
    expect(first.text.endsWith(LINE)).toBe(true);
    const sectionText = first.blocks.filter((b: { type: string }) => b.type === "section").map((b: { text: { text: string } }) => b.text.text).join("\n");
    expect(sectionText).not.toContain(LINE);
    expect(first.blocks.some((b: { block_id?: string }) => b.block_id === "actuate_input")).toBe(true);
    expect(alone.blocks).toBeUndefined();
    expect(alone.text.endsWith(LINE)).toBe(true);
  });
});

describe('mentions: "none"', () => {
  it("makes Discord notify nobody; other channels ignore it", async () => {
    const creds = discord.parseCredentials({ botToken: "bot.token" });
    const { fetch, calls } = mockFetch(json({ id: "1" }));
    await discord.create(creds, context(fetch)).send("1100000000000000000", "<@222222222222222222> failed", { mentions: "none" });
    expect(JSON.parse(calls[0]!.body).allowed_mentions).toEqual({ parse: [] });
    const t = mockFetch(json({ ok: true, result: { message_id: 1 } }));
    await telegram.create(telegram.parseCredentials({ botToken: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11" }), context(t.fetch)).send("1", "@alice hi", { mentions: "none" });
    expect(JSON.parse(t.calls[0]!.body)).toEqual({ chat_id: "1", text: "@alice hi" });
  });
});
