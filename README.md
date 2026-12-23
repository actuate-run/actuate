<p align="center">
  <a href="https://actuate.run">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.png" />
      <img src=".github/assets/banner-light.png" alt="actuate: Your AI agent decides what to do. Actuate makes sure it happens." width="100%" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://actuate.run">Website</a> ·
  <a href="https://actuate.run/docs">Docs</a> ·
  <a href="https://actuate.run/docs/getting-started/quickstart/">Quickstart</a> ·
  <a href="https://github.com/actuate-run/templates">Templates</a> ·
  <a href="https://actuate.run/docs/guides/self-hosting/">Self-hosting</a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-c2410c" /></a>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-141413" />
  <img alt="MCP" src="https://img.shields.io/badge/MCP-streamable%20HTTP%20%2B%20Tasks-141413" />
  <img alt="Runs on Cloudflare Workers" src="https://img.shields.io/badge/runs%20on-Cloudflare%20Workers-141413" />
</p>

**Actuate turns one TypeScript file into a tool your AI agent can call, over MCP or HTTP: on your machine, on your own Cloudflare account, or hosted.** The tool checks its input against a schema, never repeats a step that finished, sleeps for days at no cost, waits for payments, replies or a person's approval, and keeps its own SQLite database. Your messaging, payment and LLM keys stay out of the prompt.

```bash
npm create actuate my-bot -- --template fix-record
cd my-bot
npm install
npx actuate dev
```

That one works with nothing to set up: it lets an agent change a made-up customer's record, once you say yes. In another terminal, give it to Claude Code:

```bash
claude mcp add --transport http fix_customer_record http://localhost:8787/mcp
```

Then ask: *"Customer 812 paid by bank transfer, move them to pro."* The link to approve appears in the `actuate dev` terminal. Leave out `-- --template fix-record` for a bare starter.

Needs Node.js 22.19 or later. Run `npx actuate` inside the project folder, after `npm install`: the CLI is a dependency of the project, not a global command.

## Example

A refund tool with limits the agent can't change: amounts are capped by the schema, anything above RM 100 waits for a manager, and a repeated call for the same order gets the first refund back.

```ts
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
```

For a refund that is also recorded, and refused for good once it has been made, start from the [`refund-order` template](https://github.com/actuate-run/templates/tree/main/refund-order).

Run it with `npx actuate dev` and give it to your agent straight away, with no account:

```bash
claude mcp add --transport http refund_order http://localhost:8787/mcp
```

Then `npx actuate login` and `npx actuate deploy` host it. This one takes payments, so it needs the Maker plan (US$9 a month), with your payment and messaging providers set up in the dashboard first. `fix-record` above runs on the free Sandbox plan.

```bash
claude mcp add --transport http refund_order https://run.actuate.run/a/<actuator-id>/mcp \
  --header "Authorization: Bearer <agent token>"
```

Any MCP client works: Claude Code, Claude Desktop, Cursor, VS Code, or your own agent through an MCP SDK. Each hosted actuator also has an HTTP endpoint and an OpenAPI document. See [Connect your agent](https://actuate.run/docs/guides/connect-your-agent/).

A self-hosted actuator serves the same tool at `/mcp` of its own URL, next to the [runtime HTTP API](https://actuate.run/docs/reference/runtime-http/). Give the agent `ACTUATE_RUN_TOKEN` as its bearer token, which can only start and read runs, never `ACTUATE_TOKEN`: that one can approve. The hosted platform adds OAuth sign-in for MCP clients, one endpoint for all your actuators, and limits and analytics for each agent.

## What you get

- **Finished steps never repeat.** `ctx.step.do` journals each step, so replays and retried tool calls get the stored result back. A step that fails partway can run again, so provider calls carry an idempotency key that stays the same on every attempt. Stripe and Resend use it to skip the repeat; Chip, ToyyibPay, Billplz and most chat APIs take no key, so [check your provider](https://actuate.run/docs/concepts/capabilities/#deduplication-by-provider) before you add retries.
- **Free waits.** `sleep`, `sleepUntil` and `waitForEvent` hibernate the run. Nothing runs, and nothing is billed, until it wakes.
- **People in the loop.** `waitForApproval` and `waitForInput` send a signed, single-use link, with Approve and Reject buttons in Telegram, Slack and Discord, and resume when someone answers.
- **Its own database.** A SQLite database per actuator, with parameterised queries, migrations and CSV export. The hosted platform also exports it as `.sql`.
- **Your accounts.** Telegram, WhatsApp, Slack, Discord, email, or any URL through a custom webhook; Stripe, Chip, ToyyibPay and Billplz; Anthropic, OpenAI, Google or any OpenAI-compatible API. Credentials are yours and never reach the model.
- **Schema-checked tools.** Your Zod schemas become the MCP tool, and input is validated before anything runs. The hosted platform also generates an OpenAPI document.
- **Replay-safe by lint.** `actuate check` flags network calls, provider calls, clocks and randomness outside a step before you deploy.
- **Tested before it ships.** `actuate test` runs your tests on the real engine with a clock you control, recording fakes and a rows meter, and `actuate dev` and `actuate check --platform` apply the hosted platform's guards and deploy checks locally.
- **Open source.** The SDK, runtime, CLI and provider adapters are Apache-2.0. Self-host on Cloudflare Workers, or use the hosted platform at [actuate.run](https://actuate.run).

## How it works

`run` is replayed from the top whenever the run resumes. Completed steps return their stored result instead of running again, so the code reads top to bottom while the run itself survives restarts, retries and days of waiting.

```mermaid
sequenceDiagram
    participant Agent
    participant Actuator as Actuator (Durable Object + SQLite)
    participant Manager
    Agent->>Actuator: tools/call refund_order {amount: 240}
    Actuator->>Actuator: validate input against the schema
    Actuator->>Manager: signed approval link
    Actuator-->>Agent: WAITING (receipt with runId)
    Note over Actuator: hibernates: no memory, no cost
    Manager->>Actuator: Approve
    Actuator->>Actuator: replay run(): completed steps return stored results
    Actuator->>Actuator: step "refund" runs once
    Agent->>Actuator: actuate_get_run(runId)
    Actuator-->>Agent: REFUNDED
```

Each actuator is a Durable Object with its own SQLite database. Steps are journaled in `_actuate_steps`; sleeps and waits set an alarm or a waiting row and end the invocation. Because of replay, anything with a side effect (network, provider calls, writes, `Date.now()`) belongs inside `ctx.step.do`: provider calls outside a step throw at runtime, and `actuate check` catches the rest. Details: [Steps and replay](https://actuate.run/docs/concepts/steps-and-replay/).

## Packages

| Package | What it is |
| --- | --- |
| [`@actuate/sdk`](packages/sdk) | `defineActuator`, `ctx.step.*`, `ctx.db`, provider types |
| [`@actuate/runtime`](packages/runtime) | The step engine: journal, replay, sleeps, events, approvals and input links. Runs on `workerd` with SQLite |
| [`@actuate/cli`](packages/cli) | The `actuate` command (`init`, `dev`, `test`, `check`, `deploy`, `run`, `logs`, `doctor`, ...) and the test harness `@actuate/cli/testing` |
| [`@actuate/providers`](packages/providers) | Bring-your-own-credentials adapters for messaging, payments and LLMs |
| [`create-actuate`](packages/create-actuate) | `npm create actuate`, with [15 templates](https://github.com/actuate-run/templates) |

## Hosted or self-hosted

- **Hosted, at [actuate.run](https://actuate.run):** `npx actuate deploy`, a dashboard with runs, approvals and tables, OAuth sign-in and limits for your agents, and plans with hard monthly limits (no surprise bills). The free Sandbox plan sends messages through Telegram or a custom webhook; payments, LLMs and the other channels need Maker.
- **Self-hosted:** the open-source runtime runs an actuator as a Worker plus a SQLite-backed Durable Object, on Cloudflare or plain `workerd`, with no Actuate account. It serves MCP and the runtime HTTP API behind your own tokens. See [Self-hosting](https://actuate.run/docs/guides/self-hosting/).

## Stability

[COMPATIBILITY.md](COMPATIBILITY.md) says what stays the same between versions: the actuator contract, what steps and waits do, the journal that sleeping runs live in, the runtime HTTP API and the CLI. Before 1.0 a minor release may still break something, and the changelog says so when it does.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and conventions; security reports go through [SECURITY.md](SECURITY.md), not public issues.

```bash
pnpm install
pnpm check   # build, typecheck and test: unit tests on node:sqlite, end to end on workerd via Miniflare
```

Requires Node.js 22.19 or later and pnpm 10.

## License

[Apache-2.0](LICENSE)
