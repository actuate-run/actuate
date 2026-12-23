import { defineActuator, z } from "@actuate/sdk";

export default defineActuator({
  name: "refund_order",
  description: "Refund an order. Above RM 100 a manager approves first. Calling it again for the same order returns the first refund.",
  input: z.object({ orderId: z.string(), billId: z.string(), amount: z.number().positive().max(500) }),
  // Calling again for the same order returns the first run, for 24 hours after it completes.
  idempotencyKey: ["orderId"],
  capabilities: ["payment", "messaging"],
  async run(ctx, input) {
    if (input.amount > 100) {
      // The run pauses here (for hours if it must) until the manager taps a signed link.
      const decision = await ctx.step.waitForApproval("manager", {
        message: `Refund RM ${input.amount} for order ${input.orderId}?`,
        notify: "owner", // you, by email; or a chat ID or email address for someone else
        timeout: "24 hours",
      });
      if (!decision?.approved) return { status: "DECLINED", note: decision?.note ?? "timed out" };
    }
    // A finished step never runs again. If this one is cut off halfway, the key lets Stripe spot the repeat.
    const refund = await ctx.step.do("refund", () =>
      ctx.payment.refund({ billId: input.billId, amount: input.amount, idempotencyKey: `refund:${input.orderId}` }),
    );
    return { status: "REFUNDED", refundId: refund.id };
  },
});
