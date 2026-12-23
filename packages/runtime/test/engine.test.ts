import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { NonRetryableError, defineActuator, z, type Actuator, type Providers } from "@actuate/sdk";
import { RunManager, executePass, nodeSqlite, type ApprovalRequest } from "../src/index.js";

function harness(
  actuator: Actuator,
  opts: { providers?: Partial<Providers>; config?: unknown; manager?: Partial<ConstructorParameters<typeof RunManager>[0]> } = {},
) {
  let now = Date.parse("2026-11-02T00:00:00Z");
  const approvals: ApprovalRequest[] = [];
  const wakes: Array<number | null> = [];
  const config = (actuator.config ?? z.object({})).parse(opts.config ?? {});
  const manager = new RunManager({
    sql: nodeSqlite(new DatabaseSync(":memory:")),
    approvalSecret: "test-secret",
    approvalUrl: "https://example.test/approve",
    now: () => now,
    consoleLogs: false,
    notifyApproval: async (r) => void approvals.push(r),
    scheduleWake: (w) => void wakes.push(w),
    invoke: (request, journal) => executePass(actuator, request, { journal, config, ...(opts.providers ? { providers: opts.providers } : {}) }),
    ...opts.manager,
  });
  return {
    manager,
    approvals,
    wakes,
    advance: async (ms: number) => {
      now += ms;
      await manager.alarm();
    },
    start: (input: unknown = {}, idempotencyKey?: string) =>
      manager.start({ input: input as never, trigger: { kind: "api" }, ...(idempotencyKey ? { idempotencyKey } : {}) }),
  };
}

const tokenOf = (url: string) => new URL(url).searchParams.get("token")!;

describe("step.do", () => {
  it("memoizes completed steps across replays", async () => {
    const calls = { a: 0, b: 0 };
    const act = defineActuator({
      name: "memo",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        const a = await ctx.step.do("a", () => ++calls.a);
        await ctx.step.sleep("1 hour");
        const b = await ctx.step.do("b", () => ++calls.b);
        return { a, b };
      },
    });
    const h = harness(act);
    const { run } = await h.start();
    expect(run.status).toBe("WAITING");
    expect(run.wakeAt).toBe(Date.parse("2026-11-02T01:00:00Z"));
    expect(h.wakes.at(-1)).toBe(run.wakeAt);

    await h.advance(30 * 60_000);
    expect(h.manager.getRun(run.runId)!.status).toBe("WAITING");

    await h.advance(30 * 60_000);
    const done = h.manager.getRun(run.runId)!;
    expect(done.status).toBe("COMPLETED");
    expect(done.output).toEqual({ a: 1, b: 1 });
    expect(calls).toEqual({ a: 1, b: 1 });
    expect(h.manager.getSteps(run.runId).map((s) => [s.name, s.status])).toEqual([
      ["a", "COMPLETED"],
      ["sleep#1", "COMPLETED"],
      ["b", "COMPLETED"],
    ]);
    expect(h.wakes.at(-1)).toBeNull();
  });

  it("returns the JSON round-trip on the first pass too", async () => {
    const act = defineActuator({
      name: "roundtrip",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        const v = await ctx.step.do("d", () => ({ when: new Date(0), gone: undefined as unknown }));
        return { type: typeof v.when, hasGone: "gone" in v };
      },
    });
    const { run } = await harness(act).start();
    expect(run.output).toEqual({ type: "string", hasGone: false });
  });

  it("retries with exponential backoff, then succeeds", async () => {
    let attempts = 0;
    const act = defineActuator({
      name: "retry",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        return ctx.step.do("flaky", { retries: 3, backoff: "10s" }, ({ attempt }) => {
          attempts++;
          if (attempt < 3) throw new Error(`boom ${attempt}`);
          return attempt;
        });
      },
    });
    const h = harness(act);
    const { run } = await h.start();
    expect(run.status).toBe("WAITING");
    await h.advance(10_000); // retry 1 after 10s
    expect(h.manager.getRun(run.runId)!.status).toBe("WAITING");
    await h.advance(10_000); // retry 2 is due 20s after its failure
    expect(h.manager.getRun(run.runId)!.status).toBe("WAITING");
    await h.advance(10_000);
    expect(h.manager.getRun(run.runId)!).toMatchObject({ status: "COMPLETED", output: 3 });
    expect(attempts).toBe(3);
  });

  it("fails the run when retries are exhausted or the error is non-retryable", async () => {
    const act = defineActuator({
      name: "fail",
      description: "test",
      input: z.object({ hard: z.boolean() }),
      async run(ctx, input) {
        return ctx.step.do("x", { retries: 5 }, () => {
          throw input.hard ? new NonRetryableError("card declined") : new Error("soft");
        });
      },
    });
    const { run } = await harness(act).start({ hard: true });
    expect(run.status).toBe("FAILED");
    expect(run.error?.message).toBe("card declined");
  });

  it("lets user code catch a step failure, and replays the failure deterministically", async () => {
    const act = defineActuator({
      name: "catcher",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        let fallback = false;
        try {
          await ctx.step.do("bad", () => {
            throw new Error("nope");
          });
        } catch {
          fallback = true;
        }
        await ctx.step.sleep("1s");
        return { fallback };
      },
    });
    const h = harness(act);
    const { run } = await h.start();
    await h.advance(1000);
    expect(h.manager.getRun(run.runId)).toMatchObject({ status: "COMPLETED", output: { fallback: true } });
  });

  it("rejects duplicate and nested step names", async () => {
    const dup = defineActuator({
      name: "dup",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await ctx.step.do("same", () => 1);
        await ctx.step.do("same", () => 2);
      },
    });
    expect((await harness(dup).start()).run.error?.message).toMatch(/used twice/);

    const nested = defineActuator({
      name: "nested",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await ctx.step.do("outer", () => ctx.step.do("inner", () => 1));
      },
    });
    expect((await harness(nested).start()).run.error?.message).toMatch(/cannot be nested/);

    const together = defineActuator({
      name: "together",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await Promise.all([ctx.step.do("a", async () => 1), ctx.step.do("b", async () => 2)]);
      },
    });
    expect((await harness(together).start()).run.error?.message).toMatch(/ctx\.step\.do\("b"\) was called while step "a" was still running.*Promise\.all/);
  });
});

describe("waits", () => {
  const waiter = defineActuator({
    name: "waiter",
    description: "test",
    input: z.object({ id: z.string() }),
    async run(ctx, input) {
      const paid = await ctx.step.waitForEvent("payment", { event: `payment.${input.id}`, timeout: "2 hours" });
      return { paid };
    },
  });

  it("resumes when the event arrives", async () => {
    const h = harness(waiter);
    const { run } = await h.start({ id: "b1" });
    expect(run.status).toBe("WAITING");
    const res = await h.manager.deliverEvent("payment.b1", { amount: 50 });
    expect(res.resumed).toEqual([run.runId]);
    expect(h.manager.getRun(run.runId)).toMatchObject({ status: "COMPLETED", output: { paid: { amount: 50 } } });
  });

  it("resolves to null after the timeout", async () => {
    const h = harness(waiter);
    const { run } = await h.start({ id: "b2" });
    await h.advance(2 * 3_600_000);
    expect(h.manager.getRun(run.runId)).toMatchObject({ status: "COMPLETED", output: { paid: null } });
    // A late event is buffered, not delivered to the finished run.
    expect((await h.manager.deliverEvent("payment.b2", {})).buffered).toBe(true);
  });

  it("consumes an event that arrived before the wait started", async () => {
    const h = harness(waiter);
    expect((await h.manager.deliverEvent("payment.b3", { early: true })).buffered).toBe(true);
    const { run } = await h.start({ id: "b3" });
    expect(run).toMatchObject({ status: "COMPLETED", output: { paid: { early: true } } });
  });

  it("refuses to post approval events directly", async () => {
    await expect(harness(waiter).manager.deliverEvent("approval:x:y")).rejects.toThrow(/signed link/);
  });
});

describe("waitForApproval", () => {
  const refund = defineActuator({
    name: "refund",
    description: "test",
    input: z.object({ amount: z.number() }),
    async run(ctx, input) {
      const decision = await ctx.step.waitForApproval("manager-ok", { message: `Refund RM${input.amount}?`, notify: "boss", timeout: "1 day" });
      if (!decision?.approved) return { refunded: false, timedOut: decision === null };
      await ctx.step.do("refund", () => true);
      return { refunded: true, timedOut: false };
    },
  });

  it("notifies once with signed links and resumes on approve", async () => {
    const h = harness(refund);
    const { run } = await h.start({ amount: 80 });
    expect(run.status).toBe("WAITING");
    expect(h.approvals).toHaveLength(1);
    expect(h.approvals[0]).toMatchObject({ runId: run.runId, step: "manager-ok", notify: "boss", message: "Refund RM80?" });
    expect(h.manager.pendingApprovals()).toMatchObject([{ step: "manager-ok", message: "Refund RM80?" }]);

    const result = await h.manager.decide(tokenOf(h.approvals[0]!.approveUrl!));
    expect(result).toMatchObject({ ok: true, approved: true });
    expect(h.manager.getRun(run.runId)).toMatchObject({ status: "COMPLETED", output: { refunded: true } });

    // Single use: the reject link no longer works, and nothing re-notifies.
    expect(await h.manager.decide(tokenOf(h.approvals[0]!.rejectUrl!))).toMatchObject({ ok: false });
    expect(h.approvals).toHaveLength(1);
    expect(h.manager.pendingApprovals()).toHaveLength(0);
  });

  it("rejects tampered tokens and handles reject and timeout", async () => {
    const h = harness(refund);
    const { run } = await h.start({ amount: 10 });
    const token = tokenOf(h.approvals[0]!.rejectUrl!);
    expect(await h.manager.decide(token.slice(0, -2) + "xx")).toMatchObject({ ok: false });
    await h.manager.decide(token);
    expect(h.manager.getRun(run.runId)!.output).toEqual({ refunded: false, timedOut: false });

    const { run: run2 } = await h.start({ amount: 10 });
    await h.advance(86_400_000);
    expect(h.manager.getRun(run2.runId)!.output).toEqual({ refunded: false, timedOut: true });
    expect(await h.manager.decide(tokenOf(h.approvals[1]!.approveUrl!))).toMatchObject({ ok: false });
  });
});

describe("runs", () => {
  it("returns the first run for a repeated idempotency key", async () => {
    let n = 0;
    const act = defineActuator({
      name: "idem",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        return ctx.step.do("count", () => ++n);
      },
    });
    const h = harness(act);
    const first = await h.start({}, "key-1");
    const second = await h.start({}, "key-1");
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.run.runId).toBe(first.run.runId);
    expect(n).toBe(1);
  });

  it("still suspends when user code swallows the suspend signal", async () => {
    const act = defineActuator({
      name: "swallow",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        try {
          await ctx.step.sleep("5m");
        } catch {
          /* bad practice */
        }
        return "should not complete on first pass";
      },
    });
    const h = harness(act);
    const { run } = await h.start();
    expect(run.status).toBe("WAITING");
    await h.advance(5 * 60_000);
    expect(h.manager.getRun(run.runId)!.status).toBe("COMPLETED");
  });

  it("validates output against the output schema", async () => {
    const act = defineActuator({
      name: "outschema",
      description: "test",
      input: z.object({}),
      output: z.object({ ok: z.literal(true) }),
      async run() {
        return { ok: false } as never;
      },
    });
    expect((await harness(act).start()).run).toMatchObject({ status: "FAILED" });
  });

  it("cancels a waiting run", async () => {
    const act = defineActuator({
      name: "cancel",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await ctx.step.sleep("1h");
      },
    });
    const h = harness(act);
    const { run } = await h.start();
    expect(h.manager.cancel(run.runId)).toBe(true);
    await h.advance(3_600_000);
    expect(h.manager.getRun(run.runId)!.status).toBe("CANCELLED");
  });
});

describe("ctx.db and capabilities", () => {
  it("migrates once, binds parameters and guards reserved tables", async () => {
    const act = defineActuator({
      name: "db",
      description: "test",
      input: z.object({ name: z.string() }),
      async run(ctx, input) {
        await ctx.db.migrate(["CREATE TABLE people (name TEXT)", "ALTER TABLE people ADD COLUMN n INTEGER"]);
        await ctx.step.do("insert", () => ctx.db.sql`INSERT INTO people (name, n) VALUES (${input.name}, ${1})`);
        const rows = await ctx.db.query<{ name: string }>("SELECT name FROM people WHERE name = ?", [input.name]);
        let reserved = "";
        try {
          await ctx.db.query("SELECT * FROM _actuate_steps");
        } catch (e) {
          reserved = (e as Error).message;
        }
        return { rows, reserved };
      },
    });
    const h = harness(act);
    await h.start({ name: "Robert'); DROP TABLE people;--" });
    const { run } = await h.start({ name: "Aina" });
    expect(run.output).toMatchObject({ rows: [{ name: "Aina" }], reserved: expect.stringMatching(/reserved/) });
    expect(h.manager.listTables()).toEqual(["people"]);
    expect(h.manager.readTable("people").rows).toHaveLength(2);
  });

  it("hides Miniflare's internal table from the table list", async () => {
    // `wrangler dev` wraps a named Durable Object and adds this table to its SQLite database.
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE __miniflare_do_name (id INTEGER PRIMARY KEY, name TEXT)");
    const act = defineActuator({
      name: "db",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await ctx.db.migrate(["CREATE TABLE people (name TEXT)"]);
        return {};
      },
    });
    const h = harness(act, { manager: { sql: nodeSqlite(db) } });
    await h.start({});
    expect(h.manager.listTables()).toEqual(["people"]);
    expect(() => h.manager.readTable("__miniflare_do_name")).toThrow();
  });

  it("warns when an already-applied migration is edited", async () => {
    let first = "CREATE TABLE notes (body TEXT)";
    const act = defineActuator({
      name: "mig",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await ctx.db.migrate([first]);
        return {};
      },
    });
    const h = harness(act);
    const a = await h.start({});
    expect(h.manager.getLogs(a.run.runId)).toEqual([]);
    first = "CREATE   TABLE notes (body TEXT)"; // whitespace only: not a change
    expect(h.manager.getLogs((await h.start({})).run.runId)).toEqual([]);
    first = "CREATE TABLE notes (body TEXT, at INTEGER)";
    const c = await h.start({});
    expect(h.manager.getLogs(c.run.runId)).toMatchObject([{ level: "warn", message: expect.stringMatching(/Migration 0 changed after it was applied/) }]);
  });

  it("requires provider calls inside steps and configured providers", async () => {
    const send = vi.fn(async () => ({ id: "m1", channel: "test" }));
    const act = defineActuator({
      name: "caps",
      description: "test",
      input: z.object({ inside: z.boolean() }),
      capabilities: ["messaging"],
      async run(ctx, input) {
        if (input.inside) return ctx.step.do("send", () => ctx.messaging.send("+60123456789", "hi"));
        return ctx.messaging.send("+60123456789", "hi");
      },
    });
    const h = harness(act, { providers: { messaging: { send } } });
    expect((await h.start({ inside: false })).run.error?.message).toMatch(/inside ctx.step.do/);
    expect((await h.start({ inside: true })).run).toMatchObject({ status: "COMPLETED", output: { id: "m1" } });
    expect(send).toHaveBeenCalledTimes(1);

    const unconfigured = harness(act);
    expect((await unconfigured.start({ inside: true })).run.error?.message).toMatch(/no messaging provider is configured/);
  });
});

describe("blueprint example: deposit booking", () => {
  const deposit = defineActuator({
    name: "deposit_booking",
    description: "Books a slot, sends a payment link, waits for the webhook or reminds.",
    config: z.object({
      businessName: z.string().default("Klinik Pergigian Senyum"),
      depositAmountRM: z.number().min(10).max(500).default(50),
      reminderDelay: z.enum(["30 minutes", "2 hours", "24 hours"]).default("2 hours"),
    }),
    input: z.object({
      customerName: z.string(),
      phone: z.string().regex(/^\+60\d{9,10}$/),
      appointmentIso: z.string().datetime(),
    }),
    capabilities: ["payment", "messaging"],
    async run(ctx, input, config) {
      await ctx.db.migrate(["CREATE TABLE bookings (id TEXT PRIMARY KEY, name TEXT, phone TEXT, status TEXT)"]);
      const bookingId = await ctx.step.do("save-booking", async () => {
        await ctx.db.query("INSERT INTO bookings (id, name, phone, status) VALUES (?, ?, ?, 'PENDING')", [
          ctx.runId,
          input.customerName,
          input.phone,
        ]);
        return ctx.runId;
      });
      const payUrl = await ctx.step.do("send-link", async () => {
        const bill = await ctx.payment.createBill({ amount: config.depositAmountRM, currency: "MYR", referenceId: bookingId });
        await ctx.messaging.send(input.phone, `Hi ${input.customerName}, confirm with a RM${config.depositAmountRM} deposit: ${bill.url}`);
        return bill.url;
      });
      const paid = await ctx.step.waitForEvent("payment", { event: `payment.${bookingId}`, timeout: config.reminderDelay });
      if (!paid) {
        await ctx.step.do("remind", () => ctx.messaging.send(input.phone, `Reminder: ${payUrl}`));
        return { status: "REMINDER_SENT", bookingId };
      }
      await ctx.step.do("confirm", () => ctx.db.query("UPDATE bookings SET status='CONFIRMED' WHERE id = ?", [bookingId]));
      return { status: "CONFIRMED", bookingId };
    },
  });

  const providers = () => {
    const sent: string[] = [];
    return {
      sent,
      providers: {
        messaging: { send: async (_to: string, text: string) => (sent.push(text), { id: String(sent.length), channel: "test" }) },
        payment: {
          createBill: async (r: { amount: number; referenceId: string }) => ({
            id: "bill1",
            url: `https://pay.test/${r.referenceId}`,
            status: "pending" as const,
            amount: r.amount,
            currency: "MYR",
            referenceId: r.referenceId,
          }),
          getBill: async () => {
            throw new Error("unused");
          },
        },
      } satisfies Partial<Providers>,
    };
  };
  const input = { customerName: "Aina", phone: "+60123456789", appointmentIso: "2026-11-05T09:00:00Z" };

  it("confirms when paid", async () => {
    const p = providers();
    const h = harness(deposit, { providers: p.providers, config: { depositAmountRM: 80 } });
    const { run } = await h.start(input);
    expect(p.sent).toEqual([`Hi Aina, confirm with a RM80 deposit: https://pay.test/${run.runId}`]);
    await h.manager.deliverEvent(`payment.${run.runId}`, { status: "paid" });
    expect(h.manager.getRun(run.runId)!.output).toEqual({ status: "CONFIRMED", bookingId: run.runId });
    expect(h.manager.readTable("bookings").rows[0]).toMatchObject({ status: "CONFIRMED" });
  });

  it("reminds after the delay", async () => {
    const p = providers();
    const h = harness(deposit, { providers: p.providers });
    const { run } = await h.start(input);
    await h.advance(2 * 3_600_000);
    expect(h.manager.getRun(run.runId)!.output).toEqual({ status: "REMINDER_SENT", bookingId: run.runId });
    expect(p.sent).toHaveLength(2);
  });
});

describe("runaway guards", () => {
  const sleeper = defineActuator({
    name: "sleeper",
    description: "test",
    input: z.object({ ms: z.number() }),
    async run(ctx, input) {
      await ctx.step.sleep("nap", input.ms);
      return "woke";
    },
  });

  it("fails sleeps longer than the plan allows and clamps open-ended waits", async () => {
    const h = harness(sleeper, { manager: { passLimits: { maxWaitMs: 60_000 } } });
    expect((await h.start({ ms: 120_000 })).run.error?.message).toMatch(/longer than this plan allows/);
    expect((await h.start({ ms: 30_000 })).run.status).toBe("WAITING");

    const waiter = defineActuator({
      name: "forever",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        return { got: await ctx.step.waitForEvent("e", { event: "never" }) };
      },
    });
    const w = harness(waiter, { manager: { passLimits: { maxWaitMs: 60_000 } } });
    const { run } = await w.start();
    expect(run.wakeAt).toBe(Date.parse("2026-11-02T00:01:00Z"));
    await w.advance(60_000);
    expect(w.manager.getRun(run.runId)!.output).toEqual({ got: null });
  });

  it("clamps retries", async () => {
    let calls = 0;
    const act = defineActuator({
      name: "manyretries",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        return ctx.step.do("x", { retries: 1_000_000, backoff: "1s" }, () => {
          calls++;
          throw new Error("no");
        });
      },
    });
    const h = harness(act, { manager: { passLimits: { maxRetries: 2 } } });
    const { run } = await h.start();
    await h.advance(1_000);
    await h.advance(2_000);
    expect(h.manager.getRun(run.runId)!.status).toBe("FAILED");
    expect(calls).toBe(3);
  });

  it("defers passes the budget refuses, without losing the run", async () => {
    let open = false;
    const h = harness(sleeper, { manager: { admitPass: () => (open ? null : Date.parse("2026-12-01T00:00:00Z")) } });
    const { run } = await h.start({ ms: 1 });
    expect(run).toMatchObject({ status: "WAITING", wakeAt: Date.parse("2026-12-01T00:00:00Z"), passes: 0 });
    open = true;
    await h.advance(30 * 86_400_000);
    expect(h.manager.getRun(run.runId)).toMatchObject({ status: "WAITING" }); // now sleeping 1 ms
    await h.advance(1);
    expect(h.manager.getRun(run.runId)).toMatchObject({ status: "COMPLETED", output: "woke" });
  });

  it("caps buffered events and payload size", async () => {
    const h = harness(sleeper, { manager: { maxBufferedEvents: 3, maxEventBytes: 100 } });
    for (let i = 0; i < 10; i++) await h.manager.deliverEvent(`k${i}`, { i });
    await expect(h.manager.deliverEvent("big", { s: "x".repeat(200) })).rejects.toThrow(/too large/);
    const waiter = defineActuator({
      name: "late",
      description: "test",
      input: z.object({ k: z.string() }),
      async run(ctx, input) {
        return ctx.step.waitForEvent("e", { event: input.k, timeout: "1s" });
      },
    });
    const w = harness(waiter, { manager: { maxBufferedEvents: 3 } });
    for (let i = 0; i < 10; i++) await w.manager.deliverEvent(`k${i}`, { i });
    expect((await w.start({ k: "k9" })).run.output).toEqual({ i: 9 });
    expect((await w.start({ k: "k0" })).run.status).toBe("WAITING"); // dropped
  });

  it("prunes settled runs but keeps waiting ones", async () => {
    const h = harness(sleeper);
    const done = (await h.start({ ms: 0 })).run;
    const waiting = (await h.start({ ms: 3_600_000 })).run;
    expect(done.status).toBe("COMPLETED");
    expect(h.manager.pruneRuns(Date.parse("2026-11-03T00:00:00Z"))).toBe(1);
    expect(h.manager.getRun(done.runId)).toBeNull();
    expect(h.manager.getSteps(done.runId)).toEqual([]);
    expect(h.manager.getRun(waiting.runId)).not.toBeNull();
  });
});

describe("optional capabilities and the step clock", () => {
  const act = defineActuator({
    name: "optional_alert",
    description: "test",
    input: z.object({}),
    optionalCapabilities: ["messaging"],
    async run(ctx) {
      const sent = await ctx.step.do("alert", async ({ now }) => {
        const receipt = await ctx.messaging?.send("ops", `at ${now}`);
        return { sent: Boolean(receipt), now };
      });
      return sent;
    },
  });

  it("is undefined when unconfigured and works when configured", async () => {
    expect((await harness(act).start()).run.output).toEqual({ sent: false, now: Date.parse("2026-11-02T00:00:00Z") });
    const send = vi.fn(async () => ({ id: "1", channel: "t" }));
    const out = (await harness(act, { providers: { messaging: { send } } }).start()).run.output;
    expect(out).toMatchObject({ sent: true });
    // Optional capabilities get the step's default idempotency key too.
    expect(send).toHaveBeenCalledWith("ops", `at ${Date.parse("2026-11-02T00:00:00Z")}`, { idempotencyKey: expect.stringMatching(/:alert:send:0$/) });
  });

  it("rejects bad declarations", () => {
    expect(() =>
      defineActuator({ name: "x", description: "x", input: z.object({}), capabilities: ["messaging"], optionalCapabilities: ["messaging"], run() {} }),
    ).toThrow(/both required and optional/);
    expect(() =>
      defineActuator({ name: "x", description: "x", input: z.object({}), optionalCapabilities: ["http"], run() {} }),
    ).toThrow(/cannot be optional/);
  });
});

describe("security", () => {
  it("never writes approval links to run logs, but the owner can fetch them", async () => {
    const act = defineActuator({
      name: "gate",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        return ctx.step.waitForApproval("ok", { timeout: "1 hour" });
      },
    });
    const h = harness(act);
    const { run } = await h.start();
    expect(JSON.stringify(h.manager.getLogs(run.runId))).not.toContain("token=");
    const links = await h.manager.approvalLinks(run.runId, "ok");
    expect(links && "approveUrl" in links ? links.approveUrl : null).toBe(h.approvals[0]!.approveUrl!);
    expect(await h.manager.approvalLinks(run.runId, "nope")).toBeNull();
  });

  it("neutralises spreadsheet formulas in CSV exports", async () => {
    const { toCsv } = await import("../src/index.js");
    expect(toCsv(["a"], [{ a: "=HYPERLINK(\"x\")" }, { a: "-1" }, { a: 5 }])).toBe(`a\r\n"'=HYPERLINK(""x"")"\r\n'-1\r\n5\r\n`);
  });

  it("http refuses its own hosts (any case or trailing dot), blocked platforms and IP literals", async () => {
    const { createHttpProvider } = await import("../src/index.js");
    const http = createHttpProvider({
      allow: ["*.example.com", "run.actuate.test"],
      selfOrigins: ["https://run.actuate.test"],
      blockedHosts: ["actuate.test"],
      fetch: (async () => new Response("ok")) as typeof fetch,
    });
    await expect(http.fetch("https://RUN.actuate.test./a/x/webhook")).rejects.toThrow(/own URL/);
    await expect(http.fetch("https://1.2.3.4/")).rejects.toThrow(/IP addresses/);
    expect((await http.fetch("https://api.example.com/")).status).toBe(200);
  });
});

describe("waitForInput, approval notes, waitForEvent until", () => {
  const ask = defineActuator({
    name: "ask",
    description: "test",
    input: z.object({}),
    async run(ctx) {
      const answer = await ctx.step.waitForInput("reply", { prompt: "What should we tell the customer?", initial: "Hi,", maxLength: 50, timeout: "1 day" });
      return { answer };
    },
  });

  it("collects an answer through a signed link, once", async () => {
    const h = harness(ask);
    const { run } = await h.start();
    expect(h.approvals[0]).toMatchObject({ kind: "input", message: "What should we tell the customer?" });
    expect(h.manager.pendingApprovals()).toMatchObject([{ kind: "input", message: "What should we tell the customer?", initial: "Hi,", maxLength: 50 }]);
    expect(h.manager.getLogs(run.runId)[0]!.message).toBe('Input requested for "reply"');
    const token = tokenOf(h.approvals[0]!.answerUrl!);
    expect(await h.manager.describeLink(token)).toMatchObject({ kind: "input", prompt: "What should we tell the customer?", initial: "Hi,", maxLength: 50 });
    expect(await h.manager.decide(token, { text: "x".repeat(51) })).toMatchObject({ ok: false });
    expect(await h.manager.decide(token, { text: "   " })).toMatchObject({ ok: false });
    expect(await h.manager.decide(token, { text: " Refund approved, sorry! ", by: " Aina\n" })).toMatchObject({ ok: true });
    expect(h.manager.getRun(run.runId)!.output).toMatchObject({ answer: { text: "Refund approved, sorry!", by: "Aina", via: "link" } });
    expect(await h.manager.decide(token, { text: "again" })).toMatchObject({ ok: false });
    expect(await h.manager.describeLink(token)).toBeNull();
  });

  it("keeps an approver's note from the link page", async () => {
    const gate = defineActuator({
      name: "gate_note",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        return ctx.step.waitForApproval("ok", { message: "Send this?" });
      },
    });
    const h = harness(gate);
    const { run } = await h.start();
    const token = tokenOf(h.approvals[0]!.approveUrl!);
    expect(await h.manager.describeLink(token)).toMatchObject({ kind: "approval", approve: true, message: "Send this?" });
    await h.manager.decide(token, { note: "Fix the typo first" });
    expect(h.manager.getRun(run.runId)!.output).toMatchObject({ approved: true, note: "Fix the typo first", via: "link" });
    expect(h.manager.getRun(run.runId)!.output).not.toHaveProperty("by");
    const second = (await h.start()).run;
    await h.manager.decideDirect(second.runId, "ok", false, undefined, { by: "ops@kedai.example", via: "dashboard" });
    expect(h.manager.getRun(second.runId)!.output).toMatchObject({ approved: false, by: "ops@kedai.example", via: "dashboard" });
  });

  it("waitForEvent until: an absolute deadline an event can beat", async () => {
    const act = defineActuator({
      name: "until",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        return { got: await ctx.step.waitForEvent("e", { event: "cancel", until: Date.parse("2026-11-02T06:00:00Z") }) };
      },
    });
    const h = harness(act);
    const { run } = await h.start();
    expect(run.wakeAt).toBe(Date.parse("2026-11-02T06:00:00Z"));
    await h.advance(6 * 3_600_000);
    expect(h.manager.getRun(run.runId)!.output).toEqual({ got: null });
    const cancelled = (await h.start()).run;
    await h.manager.deliverEvent("cancel", { why: "replied" });
    expect(h.manager.getRun(cancelled.runId)!.output).toEqual({ got: { why: "replied" } });
  });

  it("fails loudly when an explicit timeout is longer than the plan allows", async () => {
    const act = defineActuator({
      name: "toolong",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        return ctx.step.waitForEvent("e", { event: "x", timeout: "30 days" });
      },
    });
    expect((await harness(act, { manager: { passLimits: { maxWaitMs: 7 * 86_400_000 } } }).start()).run.error?.message).toMatch(/longer than this plan allows/);
  });
});

describe("dashboard reads", () => {
  const noop = defineActuator({ name: "noop", description: "test", input: z.object({}), async run() {} });

  it("pages runs by run ID without skipping or repeating runs created in the same millisecond", async () => {
    const h = harness(noop); // the clock is frozen: every run shares one createdAt
    const started: string[] = [];
    for (let i = 0; i < 23; i++) started.push((await h.start()).run.runId);
    expect(new Set(h.manager.listRuns({ limit: 500 }).map((r) => r.createdAt)).size).toBe(1);

    const seen: string[] = [];
    let before: string | undefined;
    for (;;) {
      const page = h.manager.listRuns({ limit: 5, ...(before ? { before } : {}) });
      seen.push(...page.map((r) => r.runId));
      if (page.length < 5) break;
      before = page.at(-1)!.runId;
    }
    expect(seen).toHaveLength(23);
    expect(new Set(seen)).toEqual(new Set(started));
    expect(seen).toEqual([...seen].sort().reverse());
    // A createdAt cursor (older clients) can't break the tie: it skips the rest.
    expect(h.manager.listRuns({ limit: 5, before: h.manager.listRuns({ limit: 5 }).at(-1)!.createdAt })).toHaveLength(0);
  });

  it("counts table rows up to a cap", () => {
    const sql = nodeSqlite(new DatabaseSync(":memory:"));
    const h = harness(noop, { manager: { sql } });
    sql.exec("CREATE TABLE small (x)");
    sql.exec("CREATE TABLE big (x)");
    sql.exec("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30) INSERT INTO big SELECT i FROM n");
    sql.exec("INSERT INTO small VALUES (1), (2)");
    expect(h.manager.tableCounts(25)).toEqual([
      { name: "big", rows: 25, capped: true },
      { name: "small", rows: 2, capped: false },
    ]);
    expect(h.manager.tableCounts(30)[0]).toEqual({ name: "big", rows: 30, capped: false });
    expect(h.manager.countRows("big", 29)).toEqual({ rows: 29, capped: true });
    expect(() => h.manager.countRows("nope")).toThrow(/Unknown table/);
  });

  it("pages a table with a cursor: rowid keyset, or offsets for tables without a rowid", () => {
    const sql = nodeSqlite(new DatabaseSync(":memory:"));
    const h = harness(noop, { manager: { sql } });
    sql.exec("CREATE TABLE plain (name TEXT)");
    sql.exec("CREATE TABLE shadow (rowid TEXT, _rowid_ TEXT, v INTEGER)");
    sql.exec("CREATE TABLE keyed (k TEXT PRIMARY KEY, v INTEGER) WITHOUT ROWID");
    for (let i = 0; i < 12; i++) {
      sql.exec("INSERT INTO plain VALUES (?)", [`n${i}`]);
      sql.exec("INSERT INTO shadow VALUES ('x', 'y', ?)", [i]);
      sql.exec("INSERT INTO keyed VALUES (?, ?)", [`k${String(i).padStart(2, "0")}`, i]);
    }
    sql.exec("DELETE FROM plain WHERE name = 'n3'"); // a gap in the rowids

    const all = (table: string) => {
      const rows: Array<Record<string, unknown>> = [];
      const cursors: Array<string | null | undefined> = [];
      let cursor = "";
      for (;;) {
        const page = h.manager.readTable(table, { limit: 5, cursor });
        rows.push(...page.rows);
        cursors.push(page.next);
        if (!page.next) break;
        cursor = page.next;
      }
      return { rows, cursors };
    };
    const plain = all("plain");
    expect(plain.rows.map((r) => r.name)).toEqual(["n0", "n1", "n2", "n4", "n5", "n6", "n7", "n8", "n9", "n10", "n11"]);
    expect(plain.rows[0]).toEqual({ name: "n0" }); // no cursor column leaks into rows
    expect(plain.cursors[0]).toMatch(/^r\d+$/);
    const shadow = all("shadow");
    expect(shadow.rows.map((r) => r.v)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(shadow.rows[0]).toEqual({ rowid: "x", _rowid_: "y", v: 0 });
    const keyed = all("keyed");
    expect(keyed.rows.map((r) => r.v)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(keyed.cursors[0]).toBe("o5");
    expect(() => h.manager.readTable("plain", { cursor: "r1; DROP TABLE plain" })).toThrow(/cursor/);
    // Offset paging is unchanged.
    expect(h.manager.readTable("plain", { limit: 2, offset: 1 })).toEqual({ columns: ["name"], rows: [{ name: "n1" }, { name: "n2" }] });
  });

  it("wakes passes deferred while paused, but not runs still sleeping", async () => {
    const sleeper = defineActuator({
      name: "sleeper",
      description: "test",
      input: z.object({ ms: z.number() }),
      async run(ctx, input) {
        await ctx.step.sleep("nap", input.ms);
        return "woke";
      },
    });
    let paused = false;
    const h = harness(sleeper, { manager: { admitPass: () => (paused ? Date.parse("2026-11-02T00:00:00Z") + 3_600_000 : null) } });
    const short = (await h.start({ ms: 60_000 })).run;
    const long = (await h.start({ ms: 86_400_000 })).run;
    paused = true;
    await h.advance(60_000); // the short nap is due, but the pass is deferred an hour
    expect(h.manager.getRun(short.runId)).toMatchObject({ status: "WAITING", wakeAt: Date.parse("2026-11-02T01:00:00Z") });

    paused = false; // resumed
    expect(h.manager.wakeDeferred()).toBe(1);
    expect(h.manager.getRun(short.runId)!.wakeAt).toBe(Date.parse("2026-11-02T00:01:00Z"));
    expect(h.wakes.at(-1)).toBe(Date.parse("2026-11-02T00:01:00Z"));
    await h.advance(0);
    expect(h.manager.getRun(short.runId)).toMatchObject({ status: "COMPLETED", output: "woke" });
    expect(h.manager.getRun(long.runId)).toMatchObject({ status: "WAITING", wakeAt: long.wakeAt });
    expect(h.manager.wakeDeferred()).toBe(0);
  });
});

describe("default idempotency keys for provider calls", () => {
  function recorder() {
    const keys: Array<[string, string | undefined]> = [];
    const providers: Partial<Providers> = {
      messaging: { send: async (_to, text, options) => (keys.push([`send ${text}`, options?.idempotencyKey]), { id: text, channel: "test" }) },
      payment: {
        createBill: async (r) => (keys.push(["createBill", r.idempotencyKey]), { id: "b1", url: "u", status: "pending", amount: r.amount, currency: "MYR", referenceId: r.referenceId }),
        getBill: async () => {
          throw new Error("unused");
        },
        refund: async (r) => (keys.push(["refund", r.idempotencyKey]), { id: "r1", status: "succeeded" as const }),
      },
    };
    return { keys, providers };
  }

  it("gives each call in a step its own key, derived from the step's key, and leaves the caller's options alone", async () => {
    const { keys, providers } = recorder();
    const options = { format: "text" as const };
    const act = defineActuator({
      name: "keys",
      description: "test",
      input: z.object({}),
      capabilities: ["messaging", "payment"],
      async run(ctx) {
        await ctx.step.do("pay", async ({ idempotencyKey }) => {
          await ctx.payment.createBill({ amount: 5, currency: "MYR", referenceId: "r" });
          await ctx.messaging.send("a", "one", options);
          await ctx.messaging.send("b", "two");
          await ctx.payment.refund!({ billId: "b1" });
          return idempotencyKey;
        });
        await ctx.step.do("later", () => ctx.messaging.send("c", "three"));
      },
    });
    const { run } = await harness(act, { providers }).start();
    expect(run.status).toBe("COMPLETED");
    const step = `${run.runId}:pay`;
    expect(keys).toEqual([
      ["createBill", `${step}:createBill:0`],
      ["send one", `${step}:send:0`],
      ["send two", `${step}:send:1`],
      ["refund", `${step}:refund:0`],
      ["send three", `${run.runId}:later:send:0`],
    ]);
    expect(options).toEqual({ format: "text" });
  });

  it("gives a retried step the same keys, even when the retry makes other calls first", async () => {
    const { keys, providers } = recorder();
    const act = defineActuator({
      name: "retry_keys",
      description: "test",
      input: z.object({}),
      capabilities: ["messaging", "payment"],
      async run(ctx) {
        await ctx.step.do("refund", { retries: 2, backoff: "1 second" }, async ({ attempt }) => {
          if (attempt > 1) await ctx.messaging.send("ops", `retrying ${attempt}`);
          await ctx.payment.refund!({ billId: "b1" });
          await ctx.messaging.send("customer", `refunded ${attempt}`);
          if (attempt < 3) throw new Error("network blip after the refund went through");
        });
      },
    });
    const h = harness(act, { providers });
    const { run } = await h.start();
    await h.advance(1_000);
    await h.advance(2_000);
    expect(h.manager.getRun(run.runId)!.status).toBe("COMPLETED");
    const step = `${run.runId}:refund`;
    const refundKeys = keys.filter(([what]) => what === "refund").map(([, k]) => k);
    expect(refundKeys).toEqual([`${step}:refund:0`, `${step}:refund:0`, `${step}:refund:0`]);
    expect(keys.filter(([what]) => what.startsWith("send refunded")).map(([, k]) => k)).toEqual([
      `${step}:send:0`,
      `${step}:send:1`,
      `${step}:send:1`,
    ]);
    // Same position in the attempt, same key: attempts 2 and 3 agree call for call.
    expect(keys.slice(2, 5)).toEqual(keys.slice(5, 8).map(([what, k]) => [what.replace("3", "2"), k]));
  });

  it("uses a key the caller passes, and still counts that call", async () => {
    const { keys, providers } = recorder();
    const act = defineActuator({
      name: "explicit_keys",
      description: "test",
      input: z.object({}),
      capabilities: ["messaging", "payment"],
      async run(ctx) {
        await ctx.step.do("s", async ({ idempotencyKey }) => {
          await ctx.payment.refund!({ billId: "b1", idempotencyKey });
          await ctx.messaging.send("a", "mine", { idempotencyKey: "order-42-receipt" });
          await ctx.messaging.send("a", "default");
        });
      },
    });
    const { run } = await harness(act, { providers }).start();
    expect(keys).toEqual([
      ["refund", `${run.runId}:s`],
      ["send mine", "order-42-receipt"],
      ["send default", `${run.runId}:s:send:1`],
    ]);
  });

  it("keeps keys within 255 characters, distinct and stable, for long run IDs", async () => {
    const { keys, providers } = recorder();
    const act = defineActuator({
      name: "long_keys",
      description: "test",
      input: z.object({}),
      capabilities: ["messaging"],
      async run(ctx) {
        await ctx.step.do("x".repeat(200), async () => {
          await ctx.messaging.send("a", "1");
          await ctx.messaging.send("a", "2");
        });
      },
    });
    const h = harness(act, { providers });
    await h.manager.start({ input: {}, trigger: { kind: "api" }, runId: `run_${"r".repeat(60)}` });
    const [a, b] = keys.map(([, k]) => k!);
    expect(a!.length).toBeLessThanOrEqual(255);
    expect(b!.length).toBeLessThanOrEqual(255);
    expect(a).not.toBe(b);
    const again = recorder();
    await harness(act, { providers: again.providers }).manager.start({ input: {}, trigger: { kind: "api" }, runId: `run_${"r".repeat(60)}` });
    expect(again.keys.map(([, k]) => k)).toEqual([a, b]);
  });
});

describe("ctx.db.batch and ctx.db.commitWithStep", () => {
  const schema = ["CREATE TABLE stock (sku TEXT PRIMARY KEY, qty INTEGER NOT NULL CHECK (qty >= 0))", "CREATE TABLE orders (id TEXT PRIMARY KEY, sku TEXT)"];

  it("applies a batch all or nothing, and returns each statement's rows", async () => {
    let failure = "";
    let counts: unknown;
    let returned: unknown;
    const act = defineActuator({
      name: "batch",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await ctx.db.migrate(schema);
        await ctx.step.do("seed", () => ctx.db.batch([{ sql: "INSERT INTO stock VALUES (?, ?)", params: ["tea", 1] }]));
        await ctx.step.do("oversell", async () => {
          try {
            await ctx.db.batch([
              ctx.db.statement`INSERT INTO orders VALUES (${"o1"}, ${"tea"})`,
              ctx.db.statement`INSERT INTO orders VALUES (${"o2"}, ${"tea"})`,
              ctx.db.statement`UPDATE stock SET qty = qty - ${2} WHERE sku = ${"tea"}`,
            ]);
          } catch (err) {
            failure = (err as Error).message;
          }
        });
        counts = await ctx.db.first("SELECT (SELECT COUNT(*) FROM orders) AS orders, (SELECT qty FROM stock) AS qty");
        returned = await ctx.step.do("sell", () =>
          ctx.db.batch([
            ctx.db.statement`UPDATE stock SET qty = qty - ${1} WHERE sku = ${"tea"} RETURNING qty`,
            { sql: "INSERT INTO orders VALUES (?, ?)", params: ["o3", "tea"] },
            { sql: "SELECT id FROM orders" },
          ]),
        );
      },
    });
    const { run } = await harness(act).start();
    expect(run.status).toBe("COMPLETED");
    expect(failure).toMatch(/Statement 3 of 3 failed, so none were applied: .*CHECK constraint failed/);
    expect(counts).toEqual({ orders: 0, qty: 1 });
    expect(returned).toEqual([[{ qty: 0 }], [], [{ id: "o3" }]]);
  });

  it("applies the same guards as ctx.db.query to every statement", async () => {
    const errors: string[] = [];
    const act = defineActuator({
      name: "batch_guards",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        const attempts: Array<() => unknown> = [
          () => ctx.db.batch([{ sql: "SELECT 1" }, { sql: "DELETE FROM _actuate_runs" }]),
          () => ctx.db.batch([{ sql: "  /* hi */ BEGIN" }]),
          () => ctx.db.batch([{ sql: "-- note\nsavepoint a" }]),
          () => ctx.db.batch("SELECT 1" as never),
          () => ctx.db.batch([{ sql: 1 } as never]),
          () => ctx.db.commitWithStep([{ sql: "SELECT 1" }]),
          () => (ctx.db.statement as unknown as (s: string) => unknown)("SELECT 1"),
        ];
        for (const attempt of attempts) {
          try {
            await attempt();
            errors.push("no error");
          } catch (err) {
            errors.push((err as Error).message);
          }
        }
        return ctx.db.batch([]);
      },
    });
    const { run } = await harness(act).start();
    expect(run).toMatchObject({ status: "COMPLETED", output: [] });
    expect(errors).toEqual([
      expect.stringMatching(/reserved/),
      expect.stringMatching(/controls a transaction/),
      expect.stringMatching(/controls a transaction/),
      expect.stringMatching(/needs an array/),
      expect.stringMatching(/statement 1 needs sql/),
      expect.stringMatching(/inside ctx.step.do/),
      expect.stringMatching(/tagged template/),
    ]);
  });

  it("commits queued writes with the step's result: never for a failed attempt, never twice", async () => {
    let attempts = 0;
    const act = defineActuator({
      name: "commit_with_step",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await ctx.db.migrate(schema);
        const order = await ctx.step.do("order", { retries: 1, backoff: "1 second" }, async ({ attempt }) => {
          attempts++;
          ctx.db.commitWithStep([ctx.db.statement`INSERT INTO orders VALUES (${"o1"}, ${"tea"})`]);
          ctx.db.commitWithStep([{ sql: "INSERT INTO stock VALUES (?, ?)", params: ["tea", 9] }]);
          if (attempt === 1) throw new Error("provider timed out");
          return "o1";
        });
        await ctx.step.sleep("1 hour"); // the replay after this must not apply the writes again
        return { order, rows: await ctx.db.query("SELECT (SELECT COUNT(*) FROM orders) AS orders, (SELECT COUNT(*) FROM stock) AS stock") };
      },
    });
    const h = harness(act);
    const { run } = await h.start();
    expect(run.status).toBe("WAITING");
    expect(h.manager.readTable("orders", {}).rows).toEqual([]);
    await h.advance(1_000);
    expect(h.manager.readTable("orders", {}).rows).toEqual([{ id: "o1", sku: "tea" }]);
    await h.advance(60 * 60_000);
    expect(h.manager.getRun(run.runId)).toMatchObject({ status: "COMPLETED", output: { order: "o1", rows: [{ orders: 1, stock: 1 }] } });
    expect(attempts).toBe(2);
  });

  it("fails the step, and records nothing, when a queued write fails", async () => {
    const act = defineActuator({
      name: "commit_fails",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await ctx.db.migrate(schema);
        await ctx.step.do("seed", () => ctx.db.query("INSERT INTO orders VALUES ('o1', 'tea')"));
        await ctx.step.do("dup", async () => {
          ctx.db.commitWithStep([
            { sql: "INSERT INTO stock VALUES ('tea', 1)" },
            { sql: "INSERT INTO orders VALUES ('o1', 'tea')" },
          ]);
          return "done";
        });
      },
    });
    const h = harness(act);
    const { run } = await h.start();
    expect(run.status).toBe("FAILED");
    expect(run.error?.message).toMatch(/Statement 2 of 2 failed, so none were applied: .*UNIQUE constraint failed/);
    expect(h.manager.readTable("stock", {}).rows).toEqual([]);
    expect(h.manager.getSteps(run.runId).find((s) => s.name === "dup")).toMatchObject({ status: "FAILED", output: null });
  });

  it("says so when the host's journal predates batches", async () => {
    const act = defineActuator({
      name: "old_host",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await ctx.db.batch([{ sql: "SELECT 1" }]);
      },
    });
    const h = harness(act, {
      manager: {
        invoke: (request, journal) => executePass(act, request, { journal: { ...journal, batch: undefined, commitStep: undefined }, config: {} }),
      },
    });
    expect((await h.start()).run.error?.message).toMatch(/ctx.db.batch is not supported by this host/);
  });

  it("does not spend retries when an RPC host predates commitWithStep", async () => {
    let attempts = 0;
    const act = defineActuator({
      name: "old_rpc_host",
      description: "test",
      input: z.object({}),
      async run(ctx) {
        await ctx.step.do("s", { retries: 3 }, () => {
          attempts++;
          ctx.db.commitWithStep([{ sql: "SELECT 1" }]);
        });
      },
    });
    const missing = async () => {
      throw new TypeError('The RPC receiver does not implement the method "commitStep".');
    };
    const h = harness(act, {
      manager: { invoke: (request, journal) => executePass(act, request, { journal: { ...journal, commitStep: missing }, config: {} }) },
    });
    const { run } = await h.start();
    expect(run).toMatchObject({ status: "FAILED", error: { name: "NonRetryableError", message: expect.stringMatching(/commitWithStep is not supported by this host/) } });
    expect(attempts).toBe(1);
  });
});
