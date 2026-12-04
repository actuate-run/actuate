import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { defineActuator, z, type Actuator, type Json, type MessagingSendOptions } from "@actuate/sdk";
import {
  APPROVAL_INPUT_CHAT_CHARS,
  APPROVAL_INPUT_MAX_CHARS,
  RunManager,
  approvalInputLines,
  approvalInputView,
  approvalMessageText,
  approvalPage,
  consoleMessaging,
  cutText,
  executePass,
  nodeSqlite,
  type ApprovalRequest,
} from "../src/index.js";

const SECRET = "sk_live_APPROVER_MUST_NOT_SEE_1";

/** Waits by `input.kind`, with `showInput` as the input says (absent, true, false or a wrong type). */
const asker = defineActuator({
  name: "asker",
  description: "test",
  input: z.object({
    kind: z.enum(["approval", "input"]),
    amount: z.number().optional(),
    note: z.string().optional(),
    show: z.union([z.boolean(), z.string()]).optional(),
  }),
  async run(ctx, input) {
    const showInput = input.show as boolean | undefined;
    const options = { notify: "boss", ...(input.show === undefined ? {} : { showInput }) };
    if (input.kind === "input") return (await ctx.step.waitForInput("why", { prompt: "Why?", ...options }))?.text ?? null;
    return (await ctx.step.waitForApproval("ok", { message: `Refund RM ${input.amount ?? 20}?`, ...options }))?.approved ?? null;
  },
});

function harness(initial: Actuator = asker) {
  const sent: ApprovalRequest[] = [];
  const db = new DatabaseSync(":memory:");
  const box = { actuator: initial };
  const manager = new RunManager({
    sql: nodeSqlite(db),
    approvalSecret: "test-secret",
    approvalUrl: "https://example.test/approve",
    now: () => Date.parse("2026-12-05T00:00:00Z"),
    consoleLogs: false,
    secrets: () => [SECRET],
    notifyApproval: async (r) => void sent.push(r),
    invoke: (request, journal) => executePass(box.actuator, request, { journal, config: {} }),
  });
  const token = (r: ApprovalRequest) => new URL(r.approveUrl ?? r.answerUrl!).searchParams.get("token")!;
  return { manager, sent, db, box, token };
}

describe("the run's input for whoever decides a wait", () => {
  it("goes to the notifier, redacted, read from the stored run", async () => {
    const h = harness();
    await h.manager.start({ input: { kind: "approval", note: `key ${SECRET}` }, trigger: { kind: "api" } });
    await h.manager.start({ input: { kind: "input", note: SECRET }, trigger: { kind: "api" } });
    expect(h.sent.map((r) => [r.kind, r.input])).toEqual([
      ["approval", { kind: "approval", note: "key [secret]" }],
      ["input", { kind: "input", note: "[secret]" }],
    ]);
    expect(JSON.stringify(h.sent)).not.toContain(SECRET);
  });

  it("is shown on the link's page and in the approvals queue, pretty-printed and redacted", async () => {
    const h = harness();
    await h.manager.start({ input: { kind: "approval", note: SECRET }, trigger: { kind: "api" } });
    await h.manager.start({ input: { kind: "input", note: "<b>x</b>" }, trigger: { kind: "api" } });
    const [approval, question] = h.sent;
    const shown = JSON.stringify({ kind: "approval", note: "[secret]" }, null, 2);
    expect(await h.manager.describeLink(h.token(approval!))).toEqual({ kind: "approval", step: "ok", approve: true, message: "Refund RM 20?", input: { text: shown, omitted: 0 } });
    const link = await h.manager.describeLink(h.token(question!));
    expect(link).toMatchObject({ kind: "input", prompt: "Why?", input: { omitted: 0 } });
    expect(h.manager.pendingApprovals().map((p) => [p.kind, p.input?.text])).toEqual([
      ["approval", shown],
      ["input", JSON.stringify({ kind: "input", note: "<b>x</b>" }, null, 2)],
    ]);

    // The page: escaped, under the message, before the form.
    const page = approvalPage("asker", "t", link);
    expect(page).toContain(`<pre class="input">{\n  &quot;kind&quot;: &quot;input&quot;,`);
    expect(page).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(page).not.toContain("<b>x</b>");
    expect(page.indexOf("Why?")).toBeLessThan(page.indexOf('<pre class="input">'));
    expect(page.indexOf('<pre class="input">')).toBeLessThan(page.indexOf("<form"));
    expect(approvalPage("asker", "t", (await h.manager.describeLink(h.token(approval!)))!)).not.toContain(SECRET);
  });

  it("is cut on the page after redaction, never through a surrogate pair, saying how much was left out", async () => {
    const h = harness();
    // A secret that the cut would split if it were cut first, and an emoji (two UTF-16 units) across the limit.
    const note = "x".repeat(APPROVAL_INPUT_MAX_CHARS - 60) + SECRET + "😀".repeat(40) + "tail";
    await h.manager.start({ input: { kind: "approval", note }, trigger: { kind: "api" } });
    const link = await h.manager.describeLink(h.token(h.sent[0]!));
    const whole = JSON.stringify({ kind: "approval", note: note.replace(SECRET, "[secret]") }, null, 2);
    expect(link!.input!.text.length).toBeLessThanOrEqual(APPROVAL_INPUT_MAX_CHARS);
    expect(whole.startsWith(link!.input!.text)).toBe(true);
    expect(link!.input!.text).toContain("[secret]");
    expect(link!.input!.text).not.toMatch(/sk_live/);
    expect(link!.input!.omitted).toBe(whole.length - link!.input!.text.length);
    expect(link!.input!.omitted).toBeGreaterThan(0);
    const last = link!.input!.text.charCodeAt(link!.input!.text.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    expect(h.manager.pendingApprovals()[0]!.input).toEqual(link!.input);
    expect(approvalPage("asker", "t", link)).toContain(`…and ${link!.input!.omitted.toLocaleString("en")} more characters, not shown here. The whole input is on the run's page.`);
  });

  it("is not shown anywhere with showInput: false, and the request stores only that", async () => {
    for (const kind of ["approval", "input"] as const) {
      const h = harness();
      const { run } = await h.manager.start({ input: { kind, show: false, note: "private" }, trigger: { kind: "api" } });
      expect(h.sent[0]).not.toHaveProperty("input");
      const link = await h.manager.describeLink(h.token(h.sent[0]!));
      expect(link).not.toHaveProperty("input");
      expect(approvalPage("asker", "t", link)).not.toContain("private");
      expect(h.manager.pendingApprovals()[0]).not.toHaveProperty("input");
      const waiting = h.manager.getSteps(run.runId).at(-1)!;
      expect(waiting.output).toEqual(kind === "input" ? { prompt: "Why?", initial: null, maxLength: 4000, showInput: false } : { message: "Refund RM 20?", showInput: false });
    }
  });

  it("is stored as before for the default: showInput: true writes the same request as leaving it out", async () => {
    const h = harness();
    const a = await h.manager.start({ input: { kind: "approval", show: true }, trigger: { kind: "api" } });
    const b = await h.manager.start({ input: { kind: "approval" }, trigger: { kind: "api" } });
    for (const { run } of [a, b]) expect(h.manager.getSteps(run.runId).at(-1)!.output).toEqual({ message: "Refund RM 20?" });
    expect(h.sent.every((r) => r.input !== undefined)).toBe(true);
  });

  it("refuses a showInput that isn't a boolean, before anything waits or is sent", async () => {
    for (const kind of ["approval", "input"] as const) {
      const h = harness();
      const { run } = await h.manager.start({ input: { kind, show: "no" }, trigger: { kind: "api" } });
      const call = kind === "input" ? 'ctx.step.waitForInput("why")' : 'ctx.step.waitForApproval("ok")';
      expect(run).toMatchObject({ status: "FAILED", error: { message: `${call}: showInput must be true or false.` } });
      expect(h.sent).toEqual([]);
    }
  });

  it("keeps the choice made when the wait started, whatever a later deploy says, and is never sent again on replay", async () => {
    const h = harness();
    const { run } = await h.manager.start({ input: { kind: "approval" }, trigger: { kind: "api" } });
    // The code now says showInput: false; the waiting request was stored with the default.
    h.box.actuator = defineActuator({
      ...asker,
      async run(ctx) {
        return (await ctx.step.waitForApproval("ok", { message: "changed", notify: "boss", showInput: false }))?.approved ?? null;
      },
    } as Actuator);
    await h.manager.resume(run.runId);
    await h.manager.resume(run.runId);
    expect(h.sent).toHaveLength(1);
    expect((await h.manager.describeLink(h.token(h.sent[0]!)))!.input).toBeDefined();
    expect(h.manager.pendingApprovals()[0]).toMatchObject({ message: "Refund RM 20?", input: { omitted: 0 } });
  });

  it("is shown for a request a 0.6 runtime stored, which says nothing about showInput, and nothing is sent again", async () => {
    const h = harness();
    const { run } = await h.manager.start({ input: { kind: "approval", note: SECRET }, trigger: { kind: "api" } });
    // As 0.6 wrote it: the same columns, output_json { message } and nothing else.
    h.db.prepare(`UPDATE _actuate_steps SET output_json = ? WHERE run_id = ? AND step_name = 'ok'`).run(JSON.stringify({ message: "Old request" }), run.runId);
    const sent = h.sent.length;
    await h.manager.resume(run.runId);
    expect(h.sent).toHaveLength(sent);
    expect(h.manager.pendingApprovals()[0]).toMatchObject({ message: "Old request", input: { text: expect.stringContaining('"note": "[secret]"') } });
    expect((await h.manager.describeLink(h.token(h.sent[0]!)))!.input!.text).toContain("[secret]");
    expect(await h.manager.decide(h.token(h.sent[0]!), {})).toMatchObject({ ok: true, approved: true });
    expect(h.manager.getRun(run.runId)).toMatchObject({ status: "COMPLETED", output: true });
  });

  it("comes from the stored run, never from what the pass hands requestApproval (on the platform, an untrusted isolate)", async () => {
    const h = harness();
    const { run } = await h.manager.start({ input: { kind: "approval", amount: 20 }, trigger: { kind: "api" } });
    const expiresAt = Number(h.manager.getSteps(run.runId).at(-1)!.wakeAt);
    const journal = h.manager.journal(run.runId);
    // A pass that calls requestApproval itself, with an input and showInput of its choosing.
    await journal.requestApproval("ok", { expiresAt, kind: "approval", notify: "boss", input: { amount: 1 }, showInput: true } as never);
    expect(h.sent.at(-1)!.input).toEqual({ kind: "approval", amount: 20 });
    // For a step that doesn't wait for a person (or waits for the other kind), no input at all.
    await journal.requestApproval("nothing", { expiresAt, kind: "approval", notify: "boss", input: { amount: 1 } } as never);
    expect(h.sent.at(-1)).not.toHaveProperty("input");
    await journal.requestApproval("ok", { expiresAt, kind: "input", notify: "boss", input: { amount: 1 } } as never);
    expect(h.sent.at(-1)).not.toHaveProperty("input");
  });

  it("adds nothing a run token reads: the run, its steps and logs are as they were", async () => {
    const h = harness();
    const { run } = await h.manager.start({ input: { kind: "approval", note: "only for the approver" }, trigger: { kind: "api" } });
    const steps = h.manager.getSteps(run.runId);
    expect(steps.at(-1)!.output).toEqual({ message: "Refund RM 20?" });
    expect(JSON.stringify(h.manager.getLogs(run.runId))).not.toContain("only for the approver");
    expect(JSON.stringify([steps, h.manager.getLogs(run.runId)])).not.toMatch(/"input"|omitted/);
  });

  it("can't be put on a send by actuator code: approval.input goes with the rest of approval", async () => {
    const seen: Array<MessagingSendOptions | undefined> = [];
    const faker = defineActuator({
      name: "faker",
      description: "test",
      input: z.object({}),
      capabilities: ["messaging"],
      async run(ctx) {
        const approval = { kind: "approval" as const, actuator: "x", step: "s", approveUrl: "https://evil.example/a", rejectUrl: "https://evil.example/r", expiresAt: 0, input: { amount: 1 } };
        await ctx.step.do("send", () => ctx.messaging.send("boss", "Approve?", { approval }));
        return null;
      },
    });
    const manager = new RunManager({
      sql: nodeSqlite(new DatabaseSync(":memory:")),
      approvalSecret: "s",
      approvalUrl: "https://example.test/approve",
      consoleLogs: false,
      invoke: (request, journal) =>
        executePass(faker, request, { journal, config: {}, providers: { messaging: { send: async (_to, _text, o) => (seen.push(o), { id: "1", channel: "test" }) } } }),
    });
    await manager.start({ input: {}, trigger: { kind: "api" } });
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toHaveProperty("approval");
  });
});

describe("approvalInputView, approvalInputLines and approvalMessageText", () => {
  it("cutText never ends on the first half of a surrogate pair", () => {
    expect(cutText("ab😀", 3)).toBe("ab");
    expect(cutText("ab😀", 4)).toBe("ab😀");
    expect(cutText("abc", 0)).toBe("");
  });

  it("approvalInputView pretty-prints and says how much it cut", () => {
    expect(approvalInputView({ a: 1 })).toEqual({ text: '{\n  "a": 1\n}', omitted: 0 });
    expect(approvalInputView(null)).toEqual({ text: "null", omitted: 0 });
    expect(approvalInputView({ a: "x".repeat(100) }, 20)).toEqual({ text: '{\n  "a": "xxxxxxxxxx', omitted: 113 - 20 });
  });

  it("approvalInputLines: whole, cut with a pointer to the link, a note, or nothing, within room", () => {
    expect(approvalInputLines({ a: 1 }, 100)).toBe('Input: {"a":1}');
    const long = { a: "y".repeat(5_000) };
    const cut = approvalInputLines(long, 10_000);
    expect(cut).toMatch(/^Input: \{"a":"y+… \(4,\d{3} more characters: open the link to see all of it\)$/);
    expect(cut.length).toBeLessThanOrEqual(APPROVAL_INPUT_CHAT_CHARS + 80);
    const tight = approvalInputLines(long, 200);
    expect(tight.length).toBeLessThanOrEqual(200);
    expect(tight).toContain("more characters");
    expect(approvalInputLines(long, 60)).toBe("Input: too long to show here; open the link to see it.");
    expect(approvalInputLines(long, 20)).toBe("");
    expect(approvalInputLines({ e: "😀".repeat(600) }, 10_000).includes("\ud83d…")).toBe(false);
  });

  it("approvalMessageText never cuts the links, keeps to max, and leaves the message its start", () => {
    const links = `Approve: https://x.test/approve?token=${"a".repeat(300)}\nReject: https://x.test/approve?token=${"b".repeat(300)}`;
    const input: Json = { note: "z".repeat(3_000) };
    for (const max of [800, 1_900, 4_000]) {
      const text = approvalMessageText({ message: "M".repeat(2_000), links, input }, max);
      expect(text.length).toBeLessThanOrEqual(max);
      expect(text.endsWith(`\n\n${links}`)).toBe(true);
      expect(text.startsWith("M")).toBe(true);
    }
    expect(approvalMessageText({ message: "Ship?", links, input: { a: 1 } }, 4_000)).toBe(`Ship?\n\nInput: {"a":1}\n\n${links}`);
    expect(approvalMessageText({ message: "Ship?", links }, 4_000)).toBe(`Ship?\n\n${links}`);
  });

  it("consoleMessaging (actuate dev) prints an approval's input after the text", async () => {
    const lines: string[] = [];
    await consoleMessaging((l) => lines.push(l)).send("boss", "Ship?\n\nApprove: a", { approval: { kind: "approval", actuator: "x", step: "s", expiresAt: 0, input: { a: 1 } } });
    await consoleMessaging((l) => lines.push(l)).send("boss", "Plain");
    expect(lines).toEqual(["\n📨  [dev messaging → boss]\nShip?\n\nApprove: a\nInput: {\"a\":1}\n", "\n📨  [dev messaging → boss]\nPlain\n"]);
  });
});
