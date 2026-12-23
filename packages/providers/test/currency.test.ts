import { expect, it } from "vitest";
import { PROVIDERS } from "../src/index.js";
import { normaliseCurrency } from "../src/util.js";

/** Credentials each payment adapter accepts. */
const CREDENTIALS: Record<string, Record<string, string>> = {
  stripe: { secretKey: "sk_test_123", webhookSecret: "whsec_123" },
  chip: { brandId: "00000000-0000-0000-0000-000000000000", secretKey: "s", publicKey: "-----BEGIN PUBLIC KEY-----\nMA==\n-----END PUBLIC KEY-----" },
  billplz: { apiKey: "k", collectionId: "c", xSignatureKey: "x" },
  toyyibpay: { userSecretKey: "k", categoryCode: "c" },
};

it("no gateway guesses a currency: a bill without one is refused before anything is sent", async () => {
  const payment = Object.values(PROVIDERS).filter((p) => p.capability === "payment");
  expect(payment.map((p) => p.kind).sort()).toEqual(Object.keys(CREDENTIALS).sort());
  for (const p of payment) {
    let sent = 0;
    const fetch = (async () => (sent++, Response.json({}))) as unknown as typeof globalThis.fetch;
    const provider = p.create(p.parseCredentials(CREDENTIALS[p.kind]!) as never, { fetch } as never) as { createBill(r: unknown): Promise<unknown> };
    const bill = { amount: 50, referenceId: "r", customer: { email: "a@b.co" } };
    for (const currency of [undefined, "", "  "]) await expect(provider.createBill({ ...bill, currency }), p.kind).rejects.toThrow("createBill needs a currency");
    expect(sent, p.kind).toBe(0);
  }
});

it("takes any case, and says what a bad code was", () => {
  expect(normaliseCurrency(" usd ")).toBe("USD");
  expect(() => normaliseCurrency("dollars")).toThrow('got "dollars"');
});
