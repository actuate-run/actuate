---
"@actuate/sdk": minor
"@actuate/providers": minor
"@actuate/runtime": minor
"@actuate/cli": minor
"create-actuate": minor
---

**Breaking: `ctx.payment.createBill` needs a `currency`.** It used to default to `"MYR"` on every gateway, Stripe included, so a bill for 50 that named no currency charged RM50. There is no default now: a bill without one is a type error, an error from `actuate check` (`bill-needs-currency`), and refused by every gateway, `actuate dev` and `testActuator` before anything is sent.

What to do: add `currency: "MYR"` (or `"USD"`, ...) to each `createBill` call. Billplz and ToyyibPay still take only `"MYR"`. On the hosted platform this also applies to actuators you deployed earlier, because the gateway adapters run on the platform.

- **cli:** `actuate check --platform` warns when the input schema is a choice between shapes (`input-union`): the MCP tool then has no properties of its own, and some clients refuse it.
- **runtime:** what an agent reads while a run waits for a person now tells it never to approve or answer itself. A token that can only run tools can't; an agent with your terminal and your CLI login could.
- **cli:** Node.js 22.19 or later, because `wrangler`, which `actuate dev` runs on, needs it. A fresh install on 22.13 to 22.18 already failed to start.
- **runtime:** an answer or a note sent through a signed link may be up to 256 KiB once encoded (it was cut at 64 KiB), so the longest answer `waitForInput` allows fits in any script.
- `COMPATIBILITY.md` lists which platform API routes are stable from 1.0.0, and leaves out the ones that serve the dashboard, the `:retry<n>` ending of derived keys, legacy SSE, `?secret=` and plan limits.
