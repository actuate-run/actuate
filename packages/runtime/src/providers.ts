import type { Bill, CreateBillRequest, HttpProvider, MessageReceipt, MessagingProvider, OwnerNotifier, PaymentProvider, Providers } from "@actuate/sdk";

/**
 * Check a hostname against an allow-list. Entries are exact hostnames or
 * `*.example.com` wildcards (which match subdomains, not the apex).
 */
export function hostAllowed(hostname: string, allow: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return allow.some((entry) => {
    const e = entry.toLowerCase().replace(/\.$/, "");
    return e.startsWith("*.") ? host.endsWith(e.slice(1)) && host.length > e.length - 1 : host === e;
  });
}

export interface HttpProviderOptions {
  allow: readonly string[];
  /** Origins that belong to this actuator; requests to them are refused to stop webhook loops. */
  selfOrigins?: readonly string[];
  /** Hostnames (and their subdomains) that are always refused, e.g. the platform's own domains. */
  blockedHosts?: readonly string[];
  fetch?: typeof fetch;
}

/** Outbound HTTP limited to declared domains, HTTPS only, never back to the actuator itself. */
export function createHttpProvider(options: HttpProviderOptions): HttpProvider {
  const doFetch = options.fetch ?? fetch;
  return {
    async fetch(input, init) {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.protocol !== "https:") throw new Error(`ctx.http: only https:// URLs are allowed (got ${url.protocol}).`);
      // Canonical host: lowercase, punycode (URL does this), no trailing dot.
      const host = url.hostname.toLowerCase().replace(/\.+$/, "");
      const selfHosts = (options.selfOrigins ?? []).map((o) => new URL(o).hostname.toLowerCase().replace(/\.+$/, ""));
      const blocked = [...selfHosts, ...(options.blockedHosts ?? []).map((h) => h.toLowerCase().replace(/^\*\./, ""))];
      if (blocked.some((b) => host === b || host.endsWith(`.${b}`))) throw new Error("ctx.http: an actuator cannot call its own URL.");
      if (/^\[|^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) throw new Error("ctx.http: IP addresses are not allowed; use a hostname.");
      if (!hostAllowed(url.hostname, options.allow)) {
        throw new Error(`ctx.http: ${url.hostname} is not in this actuator's http.allow list.`);
      }
      return doFetch(url.toString(), { ...init, redirect: "manual" });
    },
  };
}

/** Prints messages to the console instead of sending them. Used by `actuate dev`. */
export function consoleMessaging(log: (line: string) => void = console.log): MessagingProvider {
  let n = 0;
  return {
    async send(to, text, options): Promise<MessageReceipt> {
      const id = `dev-msg-${++n}`;
      // An approval notification's input (showInput: "notify"), after the links, as a chat provider shows it.
      const shown = options?.approval?.input?.text;
      const input = typeof shown === "string" ? `\n\nInput:\n${shown || "too long to show here; open the link to see it."}` : "";
      log(`\n📨  [dev messaging → ${to}${options?.channel ? ` via ${options.channel}` : ""}]\n${text}${input}\n`);
      return { id, channel: options?.channel ?? "console" };
    },
  };
}

/** Prints `ctx.notifyOwner` messages to the console and reports them sent. Used by `actuate dev`. */
export function consoleOwnerNotifier(log: (line: string) => void = console.log): OwnerNotifier {
  return {
    async notify(message) {
      log(`\n📣  [owner notification${message.subject ? `: ${message.subject}` : ""}]\n${message.text}\n`);
      return { sent: true };
    },
  };
}

/**
 * A fake payment provider for local development. Bills are "paid" by posting
 * the event `payment.<referenceId>` to the actuator's /events endpoint.
 * Refunds always succeed and are printed. Like Stripe, the same idempotency key returns the same bill or refund
 * (inside a step the runtime supplies one per call).
 */
export function fakePayment(baseUrl = "http://localhost:8787", log: (line: string) => void = console.log): PaymentProvider {
  const bills = new Map<string, Bill>();
  const refunds = new Map<string, string>();
  const billKeys = new Map<string, string>();
  return {
    async refund(request) {
      const key = request.idempotencyKey;
      const existing = key ? refunds.get(key) : undefined;
      if (existing) return { id: existing, status: "succeeded" as const };
      const id = `dev-refund-${refunds.size + 1}`;
      refunds.set(key ?? id, id);
      log(`\n💸  [dev payment] refund ${request.amount ?? "full amount"} on ${request.billId}${request.reason ? ` (${request.reason})` : ""}: ${id}\n`);
      return { id, status: "succeeded" as const };
    },
    async createBill(request: CreateBillRequest): Promise<Bill> {
      const earlier = request.idempotencyKey ? bills.get(billKeys.get(request.idempotencyKey) ?? "") : undefined;
      if (earlier) return earlier;
      if (!request.currency) throw new Error('createBill needs a currency, such as "USD" or "MYR"'); // as every real provider does
      const id = `dev-bill-${bills.size + 1}`;
      if (request.idempotencyKey) billKeys.set(request.idempotencyKey, id);
      const bill: Bill = {
        id,
        url: `${baseUrl}/events/payment.${encodeURIComponent(request.referenceId)}`,
        status: "pending",
        amount: request.amount,
        currency: request.currency,
        referenceId: request.referenceId,
      };
      bills.set(id, bill);
      return bill;
    },
    async getBill(id) {
      const bill = bills.get(id);
      if (!bill) throw new Error(`Unknown bill ${id}`);
      return bill;
    },
  };
}

/** Providers for `actuate dev`: console messaging and a fake payment provider. */
export function devProviders(baseUrl?: string): Partial<Providers> {
  return { messaging: consoleMessaging(), payment: fakePayment(baseUrl) };
}
