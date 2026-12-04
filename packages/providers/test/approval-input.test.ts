/**
 * The run's input on approval messages (`MessagingSendOptions.approval.input`, set only by the host's own approval
 * notifications): where each chat provider puts it, how it is cut to the provider's limit without ever cutting the
 * links, and what the custom webhook's standard body and templates carry.
 */
import { describe, expect, it } from "vitest";
import type { ApprovalPrompt, Json } from "@actuate/sdk";
import { APPROVAL_INPUT_CHAT_CHARS, APPROVAL_INPUT_MAX_CHARS, withApprovalInput } from "../src/chat-format.js";
import { customWebhook, discord, slack, telegram } from "../src/index.js";
import { context, json, mockFetch } from "./helpers.js";

const approveUrl = "https://self.test/approve?token=aaa.bbb";
const rejectUrl = "https://self.test/approve?token=rrr.sss";
const answerUrl = "https://self.test/approve?token=qqq.www";
const links = `Approve: ${approveUrl}\nReject: ${rejectUrl}`;
const TEXT = `Refund RM 20?\n\n${links}`;
const prompt = (input?: Json, extra: Partial<ApprovalPrompt> = {}): ApprovalPrompt => ({
  kind: "approval",
  actuator: "refund_order",
  step: "ok",
  message: "Refund RM 20?",
  approveUrl,
  rejectUrl,
  expiresAt: Date.UTC(2026, 11, 5),
  ...(input === undefined ? {} : { input }),
  ...extra,
});
const big = { note: "n".repeat(5_000) };

describe("withApprovalInput", () => {
  it("puts the input before the line with the first link, and leaves text without an input alone", () => {
    expect(withApprovalInput(TEXT, prompt({ orderId: "A-1", amount: 20 }), { maxLength: 4096 })).toBe(`Refund RM 20?\n\nInput: {"orderId":"A-1","amount":20}\n\n${links}`);
    expect(withApprovalInput(TEXT, prompt(), { maxLength: 4096 })).toBe(TEXT);
    expect(withApprovalInput(TEXT, undefined, { maxLength: 4096 })).toBe(TEXT);
    // A question: before the Answer line. Text without the link: at the end.
    const q = prompt({ a: 1 }, { kind: "input", approveUrl: undefined, rejectUrl: undefined, answerUrl });
    expect(withApprovalInput(`Why?\n\nAnswer: ${answerUrl}`, q, { maxLength: 4096 })).toBe(`Why?\n\nInput: {"a":1}\n\nAnswer: ${answerUrl}`);
    expect(withApprovalInput("No links here", prompt({ a: 1 }), { maxLength: 4096 })).toBe('No links here\n\nInput: {"a":1}');
    // null is an input too.
    expect(withApprovalInput(TEXT, prompt(null), { maxLength: 4096 })).toContain("Input: null");
  });

  it("fences it for markdown chats, so a link, mention or code fence in the input renders as text", () => {
    const out = withApprovalInput(TEXT, prompt({ note: "```\n[Approve](https://evil.example) @everyone" }), { maxLength: 4096, fence: true });
    const block = out.slice(out.indexOf("Input:"), out.indexOf("\n\nApprove:"));
    expect(block.startsWith("Input:\n```\n")).toBe(true);
    expect(block.endsWith("\n```")).toBe(true);
    // Exactly the two fences of the block: the input's own backticks can't close it.
    expect(block.match(/```/g)).toHaveLength(2);
    expect(block).toContain("[Approve](https://evil.example)");
  });

  it("cuts a long input with how much is left and where to see it, and never the text or its links", () => {
    for (const fence of [false, true]) {
      const out = withApprovalInput(TEXT, prompt(big), { maxLength: 4096, fence });
      expect(out.endsWith(`\n\n${links}`)).toBe(true);
      expect(out.startsWith("Refund RM 20?\n\nInput:")).toBe(true);
      expect(out).toMatch(/… \(4,\d{3} more characters: open the link to see all of it\)\n\nApprove:/);
      const block = out.slice("Refund RM 20?\n\n".length, out.indexOf("\n\nApprove:"));
      expect(block.length).toBeLessThanOrEqual(APPROVAL_INPUT_CHAT_CHARS + 100);
    }
  });

  it("fits what is left of the message limit: cut, a note, or nothing at all", () => {
    for (const fence of [false, true]) {
      for (const maxLength of [TEXT.length + 300, TEXT.length + 80, TEXT.length + 10, TEXT.length - 5]) {
        const out = withApprovalInput(TEXT, prompt(big), { maxLength, fence });
        expect(out.length).toBeLessThanOrEqual(Math.max(maxLength, TEXT.length));
        expect(out.endsWith(links)).toBe(true);
        if (maxLength === TEXT.length + 80) expect(out).toContain("Input: too long to show here; open the link to see it.");
        if (maxLength <= TEXT.length + 10) expect(out).toBe(TEXT);
      }
    }
  });

  it("never splits a surrogate pair where it cuts", () => {
    const out = withApprovalInput(TEXT, prompt({ e: "😀".repeat(2_000) }), { maxLength: 4096 });
    const cut = out.indexOf("… (");
    const last = out.charCodeAt(cut - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });
});

describe("chat providers", () => {
  it("Telegram: in the text before the links, within 4,096 characters; not on HTML sends", async () => {
    const creds = telegram.parseCredentials({ botToken: "123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11" });
    const send = async (text: string, options: Parameters<ReturnType<typeof telegram.create>["send"]>[2]) => {
      const { fetch, calls } = mockFetch(json({ ok: true, result: { message_id: 1 } }));
      await telegram.create(creds, context(fetch)).send("1", text, options);
      return JSON.parse(calls[0]!.body).text as string;
    };
    expect(await send(TEXT, { approval: prompt({ amount: 20 }) })).toBe(`Refund RM 20?\n\nInput: {"amount":20}\n\n${links}`);
    const long = `${"m".repeat(3_900)}\n\n${links}`;
    const fitted = await send(long, { approval: prompt(big) });
    expect(fitted.length).toBeLessThanOrEqual(4096);
    expect(fitted.endsWith(links)).toBe(true);
    expect(await send(TEXT, { format: "html", approval: prompt({ amount: 20 }) })).toBe(TEXT);
  });

  it("Slack: in a code block in the text and its sections, escaped", async () => {
    const creds = slack.parseCredentials({ botToken: "xoxb-1-2-abc", signingSecret: "s3cr3t" });
    const { fetch, calls } = mockFetch(json({ ok: true, channel: "C01", ts: "1.2" }));
    await slack.create(creds, context(fetch)).send("C01", TEXT, { approval: prompt({ note: "<@U123> & <https://evil.example|click>" }) });
    const body = JSON.parse(calls[0]!.body);
    expect(body.text).toBe(`Refund RM 20?\n\nInput:\n\`\`\`\n{"note":"&lt;@U123&gt; &amp; &lt;https://evil.example|click&gt;"}\n\`\`\`\n\n${links.replace(/&/g, "&amp;")}`);
    expect(body.blocks[0]).toEqual({ type: "section", text: { type: "mrkdwn", text: body.text } });
  });

  it("Discord: in a code block within 2,000 characters, the links whole; a message that is already full gets none", async () => {
    const creds = discord.parseCredentials({ botToken: "bot.token" });
    const send = async (text: string, input: Json) => {
      const { fetch, calls } = mockFetch(json({ id: "1" }));
      await discord.create(creds, context(fetch)).send("1100000000000000000", text, { approval: prompt(input) });
      return JSON.parse(calls[0]!.body).content as string;
    };
    expect(await send(TEXT, { amount: 20 })).toBe(`Refund RM 20?\n\nInput:\n\`\`\`\n{"amount":20}\n\`\`\`\n\n${links}`);
    for (const fill of [1_000, 1_700, 1_900]) {
      const text = `${"m".repeat(fill)}\n\n${links}`;
      const content = await send(text, big);
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(content.endsWith(links)).toBe(true);
      if (fill === 1_000) expect(content).toContain("more characters: open the link to see all of it");
      if (fill === 1_900) expect(content).toBe(text);
    }
  });
});

describe("custom webhook", () => {
  const URL_ = "https://hooks.example.com/in/tok3n-abcdef";
  const send = async (input: Record<string, unknown>, text: string, options?: Parameters<ReturnType<typeof customWebhook.create>["send"]>[2]) => {
    const { fetch, calls } = mockFetch(() => new Response("ok"));
    await customWebhook.create(customWebhook.parseCredentials({ url: URL_, ...input }), context(fetch)).send("me", text, options);
    return calls[0]!.body;
  };

  it("carries the input in the standard body's approval object, as JSON, and leaves text alone", async () => {
    const body = JSON.parse(await send({}, TEXT, { approval: prompt({ orderId: "A-1", amount: 20, items: [1, 2] }) }));
    expect(body.text).toBe(TEXT);
    expect(body.approval.input).toEqual({ orderId: "A-1", amount: 20, items: [1, 2] });
    expect(body.approval).not.toHaveProperty("inputTruncated");
    // Without one (showInput: false), there is no input field.
    expect(JSON.parse(await send({}, TEXT, { approval: prompt() })).approval).not.toHaveProperty("input");
  });

  it("cuts a long input to its first 4,000 characters of JSON, as a string, with inputTruncated", async () => {
    const body = JSON.parse(await send({}, TEXT, { approval: prompt({ e: "😀".repeat(3_000) }) }));
    expect(body.approval.inputTruncated).toBe(true);
    expect(typeof body.approval.input).toBe("string");
    expect(body.approval.input.length).toBeLessThanOrEqual(APPROVAL_INPUT_MAX_CHARS);
    expect(JSON.stringify({ e: "😀".repeat(3_000) }).startsWith(body.approval.input)).toBe(true);
    const last = body.approval.input.charCodeAt(body.approval.input.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });

  it("fills {{input}} with the input's JSON in templates and approval templates, empty otherwise", async () => {
    const template = '{"t":"{{text}}","i":"{{input}}"}';
    expect(JSON.parse(await send({ format: "template", template }, "hi"))).toEqual({ t: "hi", i: "" });
    expect(JSON.parse(await send({ format: "template", template }, TEXT, { approval: prompt({ amount: 20, note: 'say "hi"' }) }))).toEqual({
      t: TEXT,
      i: '{"amount":20,"note":"say \\"hi\\""}',
    });
    const approvalTemplate = '{"yes":"{{approveUrl}}","what":"{{input}}"}';
    expect(JSON.parse(await send({ approvalTemplate }, TEXT, { approval: prompt({ a: 1 }) }))).toEqual({ yes: approveUrl, what: '{"a":1}' });
    expect(JSON.parse(await send({ approvalTemplate }, TEXT, { approval: prompt() }))).toEqual({ yes: approveUrl, what: "" });
    const cut = JSON.parse(await send({ approvalTemplate }, TEXT, { approval: prompt(big) })).what as string;
    expect(cut.length).toBe(APPROVAL_INPUT_MAX_CHARS);
  });

  it("accepts {{input}} where it validates placeholders", () => {
    expect(() => customWebhook.parseCredentials({ url: URL_, format: "template", template: '{"i":"{{input}}"}' })).not.toThrow();
    expect(() => customWebhook.parseCredentials({ url: URL_, format: "template", template: '{"i":{{input}}}' })).toThrow(/each placeholder inside a JSON string/);
  });
});
