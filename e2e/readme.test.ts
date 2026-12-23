/** The README's example is examples/refund-order.ts (typechecked and linted there), verbatim. */
import { testActuator } from "../packages/cli/src/testing.js";
import refundOrder from "../examples/refund-order.js";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("README shows examples/refund-order.ts exactly", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const example = readFileSync(new URL("../examples/refund-order.ts", import.meta.url), "utf8").trim();
  expect(readme).toContain("```ts\n" + example + "\n```");
});

it("the README's refund tool gives a repeated call the first refund", async () => {
  const t = testActuator(refundOrder);
  const input = { orderId: "A-1", billId: "bill-1", amount: 40 };
  const first = await t.start(input);
  const again = await t.start(input);
  expect(again.runId).toBe(first.runId);
  expect(t.refunds).toMatchObject([{ billId: "bill-1", amount: 40, idempotencyKey: "refund:A-1" }]);
});
