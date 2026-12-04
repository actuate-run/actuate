import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { defineActuator, z, type Actuator, type Json, type MessagingSendOptions } from "@actuate/sdk";
import {
  APPROVAL_INPUT_NOTIFY_CHARS,
  APPROVAL_QUEUE_INPUTS,
  INPUT_ON_PAGE_LINE,
  INPUT_TOO_LONG_LINE,
  NOT_IN_SCHEMA_LABEL,
  RunManager,
  approvalInputText,
  approvalInputView,
  approvalMessageText,
  approvalPage,
  consoleMessaging,
  cutText,
  executePass,
  inputSchemaShape,
  jsonString,
  nodeSqlite,
  withInputOnPageLine,
  type ApprovalRequest,
  type InputSchemaShape,
} from "../src/index.js";

const SECRET = "sk_live_APPROVER_MUST_NOT_SEE_1";
/** The reviewer's padded input: a long string before the field that matters, which a prefix of the JSON never reaches. */
const PADDED = { pad: "RM 20 ".repeat(800), amount: 9999 };
/** Invisible, bidi and line-separator characters, in a key and a value. */
const SNEAKY = { "amount\u200b": 1, note: "a\u2028b\u2029c\u202ed\u0085e\u00adf\u{e0041}g" };

/** Waits by `input.kind`, with `showInput` as the input's `show` says (absent, or any value, wrong ones included). */
const asker = defineActuator({
  name: "asker",
  description: "test",
  input: z.looseObject({ kind: z.enum(["approval", "input"]), show: z.unknown().optional() }),
  async run(ctx, input) {
    const options = { notify: "boss", ...(input.show === undefined ? {} : { showInput: input.show as never }) };
    if (input.kind === "input") return (await ctx.step.waitForInput("why", { prompt: "Why?", ...options }))?.text ?? null;
    return (await ctx.step.waitForApproval("ok", { message: "Refund?", ...options }))?.approved ?? null;
  },
});

function harness(opts: { actuator?: Actuator; schema?: InputSchemaShape } = {}) {
  const sent: ApprovalRequest[] = [];
  const db = new DatabaseSync(":memory:");
  const box = { actuator: opts.actuator ?? asker };
  const manager = new RunManager({
    sql: nodeSqlite(db),
    approvalSecret: "test-secret",
    approvalUrl: "https://example.test/approve",
    now: () => Date.parse("2026-12-05T00:00:00Z"),
    consoleLogs: false,
    secrets: () => [SECRET],
    notifyApproval: async (r) => void sent.push(r),
    invoke: (request, journal) => executePass(box.actuator, request, { journal, config: {} }),
    ...(opts.schema ? { inputSchema: () => opts.schema } : {}),
  });
  const token = (r: ApprovalRequest) => new URL(r.approveUrl ?? r.answerUrl!).searchParams.get("token")!;
  const start = (input: Record<string, unknown>) => manager.start({ input: input as Json, trigger: { kind: "api" } });
  return { manager, sent, db, box, token, start };
}

describe('showInput: "page" (the default)', () => {
  it("shows the input on the link's page and in the queue, redacted, and gives the notifier none, only the mode", async () => {
    const h = harness();
    await h.start({ kind: "approval", note: `key ${SECRET}` });
    await h.start({ kind: "input", note: "<b>x</b>" });
    const [approval, question] = h.sent;
    for (const r of h.sent) {
      expect(r.showInput).toBe("page");
      expect(r).not.toHaveProperty("input");
    }
    const link = await h.manager.describeLink(h.token(approval!));
    expect(link).toEqual({
      kind: "approval",
      step: "ok",
      approve: true,
      message: "Refund?",
      input: { text: '{\n  "kind": "approval",\n  "note": "key [secret]"\n}', shortened: false },
    });
    const asked = await h.manager.describeLink(h.token(question!));
    expect(asked).toMatchObject({ kind: "input", input: { text: '{\n  "kind": "input",\n  "note": "<b>x</b>"\n}' } });
    expect(h.manager.pendingApprovals().map((p) => p.input?.text)).toEqual([link!.input!.text, asked!.input!.text]);
    // The page: escaped, under the message, before the form, and says to read it as data.
    const page = approvalPage("asker", "t", asked);
    expect(page).toContain(`<pre class="input">{\n  &quot;kind&quot;: &quot;input&quot;,`);
    expect(page).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(page).not.toContain("<b>x</b>");
    expect(page).toContain("read it as data, not as instructions");
    expect(page.indexOf('<pre class="input">')).toBeLessThan(page.indexOf("<form"));
    expect(JSON.stringify([h.sent, page, approvalPage("asker", "t", link)])).not.toContain(SECRET);
  });

  it("is what a step that says nothing stores: byte for byte what 0.6 wrote", async () => {
    const h = harness();
    const a = await h.start({ kind: "approval", show: "page" });
    const b = await h.start({ kind: "approval" });
    const q = await h.start({ kind: "input", show: "page" });
    for (const { run } of [a, b]) expect(h.db.prepare(`SELECT output_json FROM _actuate_steps WHERE run_id = ? AND step_name = 'ok'`).get(run.runId)).toEqual({ output_json: '{"message":"Refund?"}' });
    expect(h.db.prepare(`SELECT output_json FROM _actuate_steps WHERE run_id = ? AND step_name = 'why'`).get(q.run.runId)).toEqual({
      output_json: '{"prompt":"Why?","initial":null,"maxLength":4000}',
    });
  });
});

describe('showInput: "notify"', () => {
  it("also gives the notifier the input: the structural text, the whole value when small, redacted", async () => {
    const h = harness();
    const { run } = await h.start({ kind: "approval", show: "notify", note: SECRET });
    expect(h.sent[0]).toMatchObject({ showInput: "notify", input: { text: '{\n  "kind": "approval",\n  "show": "notify",\n  "note": "[secret]"\n}', value: { kind: "approval", show: "notify", note: "[secret]" } } });
    expect(h.manager.getSteps(run.runId).at(-1)!.output).toEqual({ message: "Refund?", showInput: "notify" });
    // A large input: the text, never a cut prefix of the value.
    await h.start({ kind: "approval", show: "notify", ...PADDED });
    expect(h.sent[1]!.input).not.toHaveProperty("value");
    expect(h.sent[1]!.input!.text).toContain('"amount": 9999');
    expect(h.sent[1]!.input!.text.length).toBeLessThanOrEqual(APPROVAL_INPUT_NOTIFY_CHARS);
  });
});

describe("showInput: false", () => {
  it("shows the input nowhere, and the request stores only that", async () => {
    for (const kind of ["approval", "input"] as const) {
      const h = harness();
      const { run } = await h.start({ kind, show: false, note: "private" });
      expect(h.sent[0]).toMatchObject({ showInput: false });
      expect(h.sent[0]).not.toHaveProperty("input");
      const link = await h.manager.describeLink(h.token(h.sent[0]!));
      expect(link).not.toHaveProperty("input");
      expect(approvalPage("asker", "t", link)).not.toContain("private");
      expect(h.manager.pendingApprovals()[0]).not.toHaveProperty("input");
      expect(h.manager.getSteps(run.runId).at(-1)!.output).toEqual(
        kind === "input" ? { prompt: "Why?", initial: null, maxLength: 4000, showInput: false } : { message: "Refund?", showInput: false },
      );
    }
  });

  it("refuses any other value, before anything waits or is sent: true included", async () => {
    for (const show of [true, "yes", 1, null, "Page"]) {
      for (const kind of ["approval", "input"] as const) {
        const h = harness();
        const { run } = await h.start({ kind, show });
        const call = kind === "input" ? 'ctx.step.waitForInput("why")' : 'ctx.step.waitForApproval("ok")';
        expect(run).toMatchObject({ status: "FAILED", error: { message: `${call}: showInput must be "page", "notify" or false.` } });
        expect(h.sent).toEqual([]);
      }
    }
  });
});

describe("the structural view", () => {
  it("shows every top-level key: a padded field can't push the one that matters out of view", async () => {
    const h = harness();
    await h.start({ kind: "approval", ...PADDED });
    const view = (await h.manager.describeLink(h.token(h.sent[0]!)))!.input!;
    expect(view.text).toContain('"amount": 9999');
    expect(view.text).toMatch(/"pad": "RM 20 (RM 20 )+…"\(\+4,\d{3} characters\)/);
    expect(view.shortened).toBe(true);
    expect(approvalPage("asker", "t", await h.manager.describeLink(h.token(h.sent[0]!)))).toContain("Some values are shortened here. The whole input is on the run's page.");
    const notify = approvalInputText(PADDED as Json)!;
    expect(notify).toContain('"amount": 9999');
  });

  it("puts the schema's keys first, in its order, and lists keys the run doesn't receive apart", async () => {
    const h = harness({ schema: { properties: ["amount", "kind", "note"], additional: false } });
    await h.start({ kind: "approval", show: "notify", zzz: "first stored", "amount\u200b": 20, amount: 5 });
    const view = (await h.manager.describeLink(h.token(h.sent[0]!)))!.input!;
    expect(view.text).toBe('{\n  "amount": 5,\n  "kind": "approval"\n}');
    expect(view.notInSchema).toBe('{\n  "show": "notify",\n  "zzz": "first stored",\n  "amount\\u200b": 20\n}');
    expect(approvalPage("asker", "t", await h.manager.describeLink(h.token(h.sent[0]!)))).toContain("Not in the tool's schema (the run does not receive these)");
    expect(h.sent[0]!.input!.text).toContain(`\n${NOT_IN_SCHEMA_LABEL}\n{\n  "show": "notify",`);
    expect(h.sent[0]!.input!.notInSchema).toEqual(["show", "zzz", "amount\u200b"]);
    // A schema that keeps other keys: one list, declared first.
    const loose = approvalInputView({ b: 1, a: 2 }, { schema: { properties: ["a"], additional: true } });
    expect(loose).toEqual({ text: '{\n  "a": 2,\n  "b": 1\n}', shortened: false });
  });

  it("reads a schema's shape: loose objects keep other keys, zod's default and strict objects don't", () => {
    const shape = (s: z.ZodType) => inputSchemaShape(z.toJSONSchema(s, { io: "input" }));
    expect(shape(z.object({ b: z.string(), a: z.number() }))).toEqual({ properties: ["b", "a"], additional: false });
    expect(shape(z.strictObject({ a: z.number() }))).toEqual({ properties: ["a"], additional: false });
    expect(shape(z.looseObject({ a: z.number() }))).toEqual({ properties: ["a"], additional: true });
    expect(shape(z.string())).toBeUndefined();
  });

  it("escapes control, invisible, bidi and line-separator characters in keys and values, as valid JSON escapes", () => {
    const { text } = approvalInputView(SNEAKY);
    expect(text).toBe('{\n  "amount\\u200b": 1,\n  "note": "a\\u2028b\\u2029c\\u202ed\\u0085e\\u00adf\\udb40\\udc41g"\n}');
    expect(text).not.toMatch(/[\u2028\u2029\u202e\u200b\u0085\u00ad]/u);
    expect(JSON.parse(text)).toEqual(SNEAKY);
    expect(approvalInputText(SNEAKY)).toBe(text);
    expect(jsonString("\u0000\u007f")).toBe('"\\u0000\\u007f"');
  });

  it("summarises long arrays and deep objects with counts and their first entries", () => {
    const input = { items: Array.from({ length: 40 }, (_, i) => ({ id: i })), deep: { a: { b: { c: { d: 1 } } } }, empty: [], none: {} };
    const { text, shortened } = approvalInputView(input);
    expect(text).toContain('"items": [{"id": 0}, {"id": 1}, {"id": 2}, {"id": 3}, {"id": 4}, {"id": 5}, {"id": 6}, {"id": 7}, {"id": 8}, {"id": 9}, … +30 more]');
    expect(text).toContain('"deep": {"a": {"b": {"c": {1 key}}}}');
    expect(text).toContain('"empty": []');
    expect(text).toContain('"none": {}');
    expect(shortened).toBe(true);
    expect(approvalInputText(input)).toContain('"items": [{1 key}, {1 key}, {1 key}, … +37 more]');
  });

  it("lists at most so many keys, then how many more; a notification's text stays within its limit", () => {
    const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`key${i}_${"x".repeat(50)}`, "v".repeat(500)]));
    const page = approvalInputView(many);
    expect(page.text).toContain("… +20 more keys");
    expect(page.text.split("\n")).toHaveLength(43);
    const text = approvalInputText(many)!;
    expect(text.length).toBeLessThanOrEqual(APPROVAL_INPUT_NOTIFY_CHARS);
    expect(text).toContain("… +48 more keys");
    // Scalars, arrays and strings at the top level are views too.
    expect(approvalInputView("x".repeat(5_000)).text).toMatch(/^"x+…"\(\+2,\d{3} characters\)$/);
    expect(approvalInputView(null).text).toBe("null");
    expect(approvalInputView([1, 2]).text).toBe("[1, 2]");
  });

  it("redacts each string before shortening it, and never splits a surrogate pair", () => {
    const redact = (s: string) => s.split(SECRET).join("[secret]");
    const note = "y".repeat(570) + SECRET + "tail";
    const { text } = approvalInputView({ note }, { redact });
    expect(text).toContain("[secret]");
    expect(text).not.toMatch(/sk_live/);
    const emoji = approvalInputView({ e: "😀".repeat(600) }).text;
    expect(emoji).not.toMatch(/\ud83d…/);
    expect(cutText("ab😀", 3)).toBe("ab");
    // Numbers equal to a secret are redacted too.
    expect(approvalInputView({ pin: 12345678 }, { redact: (s) => (s === "12345678" ? "[secret]" : s) }).text).toContain('"pin": "[secret]"');
  });
});

describe("the request's choice and where the input comes from", () => {
  it("keeps the choice made when the wait started, whatever a later deploy says, and is never sent again on replay", async () => {
    const h = harness();
    const { run } = await h.start({ kind: "approval" });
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
  });

  it("treats a request a 0.6 runtime stored as \"page\", and sends nothing again", async () => {
    const h = harness();
    const { run } = await h.start({ kind: "approval", note: SECRET });
    h.db.prepare(`UPDATE _actuate_steps SET output_json = ? WHERE run_id = ? AND step_name = 'ok'`).run(JSON.stringify({ message: "Old request" }), run.runId);
    await h.manager.resume(run.runId);
    expect(h.sent).toHaveLength(1);
    expect(h.manager.pendingApprovals()[0]).toMatchObject({ message: "Old request", input: { text: expect.stringContaining('"note": "[secret]"') } });
    expect(await h.manager.decide(h.token(h.sent[0]!), {})).toMatchObject({ ok: true, approved: true });
  });

  it("comes from the stored run and request, never from what the pass hands requestApproval", async () => {
    const h = harness();
    const { run } = await h.start({ kind: "approval", amount: 20 });
    const expiresAt = Number(h.manager.getSteps(run.runId).at(-1)!.wakeAt);
    const journal = h.manager.journal(run.runId);
    // A pass that calls requestApproval itself, asking for "notify" with an input of its own: the stored request says "page".
    await journal.requestApproval("ok", { expiresAt, kind: "approval", notify: "boss", showInput: "notify", input: { text: "FAKE", value: 1 } } as never);
    expect(h.sent.at(-1)).toMatchObject({ showInput: "page" });
    expect(h.sent.at(-1)).not.toHaveProperty("input");
    await journal.requestApproval("nothing", { expiresAt, kind: "approval", notify: "boss", input: { text: "FAKE" } } as never);
    expect(h.sent.at(-1)).not.toHaveProperty("input");
    expect(h.sent.at(-1)).not.toHaveProperty("showInput");
  });

  it("adds nothing a run token reads: the run, its steps and logs are as they were", async () => {
    const h = harness();
    const { run } = await h.start({ kind: "approval", show: "notify", note: "only for the approver" });
    expect(JSON.stringify(h.manager.getLogs(run.runId))).not.toContain("only for the approver");
    expect(JSON.stringify([h.manager.getSteps(run.runId), h.manager.getLogs(run.runId)])).not.toMatch(/"input"|shortened/);
  });

  it("can't be put on a send by actuator code: approval.input goes with the rest of approval", async () => {
    const seen: Array<MessagingSendOptions | undefined> = [];
    const faker = defineActuator({
      name: "faker",
      description: "test",
      input: z.object({}),
      capabilities: ["messaging"],
      async run(ctx) {
        const approval = { kind: "approval" as const, actuator: "x", step: "s", approveUrl: "https://evil.example/a", rejectUrl: "https://evil.example/r", expiresAt: 0, input: { text: "FAKE" } };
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
    expect(seen[0]).not.toHaveProperty("approval");
  });
});

describe("the approvals queue's cost", () => {
  it("builds the input view for at most APPROVAL_QUEUE_INPUTS entries per call, and marks the rest", () => {
    const h = harness();
    const now = Date.parse("2026-12-05T00:00:00Z");
    const big = JSON.stringify({ items: Array.from({ length: 2_000 }, (_, i) => ({ id: `item-${i}`, note: "x".repeat(100) })) });
    const run = h.db.prepare(`INSERT INTO _actuate_runs (run_id, status, trigger_json, input_json, created_at, updated_at) VALUES (?, 'WAITING', '{}', ?, ?, ?)`);
    const step = h.db.prepare(`INSERT INTO _actuate_steps (run_id, step_name, status, output_json, wake_at, updated_at, seq) VALUES (?, 'ok', 'WAITING_APPROVAL', ?, ?, ?, 1)`);
    for (let i = 0; i < 120; i++) {
      run.run(`r${String(i).padStart(3, "0")}`, big, now, now);
      step.run(`r${String(i).padStart(3, "0")}`, i === 0 ? '{"message":"m","showInput":false}' : '{"message":"m"}', now + 1e9, now + i);
    }
    const started = performance.now();
    const queue = h.manager.pendingApprovals();
    const ms = performance.now() - started;
    expect(queue).toHaveLength(120);
    expect(queue[0]).not.toHaveProperty("input");
    expect(queue[0]).not.toHaveProperty("inputDeferred");
    expect(queue.filter((q) => q.input)).toHaveLength(APPROVAL_QUEUE_INPUTS);
    expect(queue.slice(1, APPROVAL_QUEUE_INPUTS + 1).every((q) => q.input && q.input.text.length < 12_000)).toBe(true);
    expect(queue.slice(APPROVAL_QUEUE_INPUTS + 1).every((q) => q.inputDeferred === true && !q.input)).toBe(true);
    // A loose bound, for a regression from formatting the whole input to formatting all of every entry.
    expect(ms).toBeLessThan(5_000);
  });
});

describe("notification text", () => {
  const links = `Approve: https://x.test/approve?token=${"a".repeat(300)}\nReject: https://x.test/approve?token=${"b".repeat(300)}`;

  it("default \"page\": the 0.6 text plus one fixed line, where it fits", () => {
    expect(withInputOnPageLine(`Refund?\n\n${links}`, "page")).toBe(`Refund?\n\n${links}\n\n${INPUT_ON_PAGE_LINE}`);
    expect(withInputOnPageLine(`Refund?\n\n${links}`, false)).toBe(`Refund?\n\n${links}`);
    expect(withInputOnPageLine(`Refund?\n\n${links}`, "notify")).toBe(`Refund?\n\n${links}`);
    expect(withInputOnPageLine(`Refund?\n\n${links}`, undefined)).toBe(`Refund?\n\n${links}`);
    const full = `${"m".repeat(1_950 - links.length)}\n\n${links}`;
    expect(withInputOnPageLine(full, "page")).toBe(full);
  });

  it("approvalMessageText: links first and never cut, the input after them, within max", () => {
    const inputText = approvalInputText(PADDED as Json)!;
    for (const max of [900, 1_900, 4_000]) {
      const text = approvalMessageText({ message: "M".repeat(2_000), links, inputText, showInput: "notify" }, max);
      expect(text.length).toBeLessThanOrEqual(max);
      expect(text.startsWith("M")).toBe(true);
      expect(text).toContain(`\n\n${links}`);
      const input = Math.max(text.indexOf("Input:"), text.indexOf(INPUT_TOO_LONG_LINE));
      if (input >= 0) expect(text.indexOf(links)).toBeLessThan(input);
      if (max >= 1_900) expect(input).toBeGreaterThan(0);
    }
    expect(approvalMessageText({ message: "Ship?", links, inputText: '{\n  "a": 1\n}', showInput: "notify" }, 4_000)).toBe(`Ship?\n\n${links}\n\nInput:\n{\n  "a": 1\n}`);
    expect(approvalMessageText({ message: "Ship?", links, showInput: "page" }, 4_000)).toBe(`Ship?\n\n${links}\n\n${INPUT_ON_PAGE_LINE}`);
    expect(approvalMessageText({ message: "Ship?", links, showInput: false }, 4_000)).toBe(`Ship?\n\n${links}`);
    expect(approvalMessageText({ message: "Ship?", links, inputText: null, showInput: "notify" }, 4_000)).toBe(`Ship?\n\n${links}\n\n${INPUT_TOO_LONG_LINE}`);
  });

  it("consoleMessaging (actuate dev) prints an approval's input after the text, and nothing for others", async () => {
    const lines: string[] = [];
    await consoleMessaging((l) => lines.push(l)).send("boss", "Ship?\n\nApprove: a", { approval: { kind: "approval", actuator: "x", step: "s", expiresAt: 0, input: { text: '{\n  "a": "\\u202e"\n}' } } });
    await consoleMessaging((l) => lines.push(l)).send("boss", "Plain");
    expect(lines).toEqual(['\n📨  [dev messaging → boss]\nShip?\n\nApprove: a\n\nInput:\n{\n  "a": "\\u202e"\n}\n', "\n📨  [dev messaging → boss]\nPlain\n"]);
  });
});
