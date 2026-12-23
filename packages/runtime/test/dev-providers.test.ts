import { describe, expect, it } from "vitest";
import { consoleOwnerNotifier, fakePayment } from "../src/index.js";

describe("consoleOwnerNotifier (actuate dev)", () => {
  it("prints the message where the developer sees it, and reports it sent", async () => {
    const lines: string[] = [];
    const owner = consoleOwnerNotifier((l) => lines.push(l));
    const base = { runId: "run_1", actuator: "a", idempotencyKey: "run_1:s:notifyOwner:0" };
    expect(await owner.notify({ ...base, text: "3 refunds are waiting", subject: "Refunds" })).toEqual({ sent: true });
    expect(await owner.notify({ ...base, text: "No subject" })).toEqual({ sent: true });
    expect(lines).toEqual(["\n📣  [owner notification: Refunds]\n3 refunds are waiting\n", "\n📣  [owner notification]\nNo subject\n"]);
  });
});

describe("fakePayment (actuate dev)", () => {
  it("creates bills paid through the local events route", async () => {
    const pay = fakePayment("http://localhost:9999", () => {});
    const bill = await pay.createBill({ amount: 50, currency: "MYR", referenceId: "run_1" });
    expect(bill.url).toBe("http://localhost:9999/events/payment.run_1");
    expect(await pay.getBill(bill.id)).toEqual(bill);
    await expect(pay.createBill({ amount: 50, referenceId: "r" } as never)).rejects.toThrow('createBill needs a currency, such as "USD" or "MYR"');
    // Like Stripe: a retried step's createBill (same key) gets the same bill; another key, a new one.
    const keyed = await pay.createBill({ amount: 50, currency: "MYR", referenceId: "run_2", idempotencyKey: "run_2:bill:createBill:0" });
    expect(await pay.createBill({ amount: 50, currency: "MYR", referenceId: "run_2", idempotencyKey: "run_2:bill:createBill:0" })).toEqual(keyed);
    expect((await pay.createBill({ amount: 50, currency: "MYR", referenceId: "run_2", idempotencyKey: "run_2:bill:createBill:1" })).id).not.toBe(keyed.id);
  });

  it("refunds, so refund templates run locally without a real provider", async () => {
    const lines: string[] = [];
    const pay = fakePayment(undefined, (l) => lines.push(l));
    expect(pay.refund).toBeTypeOf("function");
    const first = await pay.refund!({ billId: "pi_1", amount: 120, idempotencyKey: "k1" });
    expect(first).toEqual({ id: "dev-refund-1", status: "succeeded" });
    // A retried step reuses its idempotency key and gets the same refund back.
    expect(await pay.refund!({ billId: "pi_1", amount: 120, idempotencyKey: "k1" })).toEqual(first);
    expect((await pay.refund!({ billId: "pi_2" })).id).toBe("dev-refund-2");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/refund 120 on pi_1/);
  });
});
