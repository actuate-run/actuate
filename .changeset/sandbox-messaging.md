---
"@actuate/sdk": minor
"@actuate/runtime": minor
"@actuate/cli": minor
"@actuate/providers": minor
"create-actuate": minor
---

The hosted Sandbox plan can send messages.

- **cli:** the local mirror of the platform's plans follows the hosted Sandbox, which now has the `messaging` capability through Telegram and a custom webhook, up to 50 messages a day (payment and LLM stay on Maker and Agency). **Behaviour change:** an actuator that declares `messaging` now passes `actuate check --platform --plan sandbox` (which exits 0 where it exited 1), `actuate deploy`'s checks, `actuate dev`'s guards and `testActuator(actuator, { plan: "sandbox" })`, where they refused `ctx.messaging` before.
- **cli:** `actuate dev` with the Sandbox plan refuses a send through a messaging kind the plan doesn't allow (a Slack, WhatsApp, Discord or Resend provider in `.dev.vars`), with the platform's wording: `The Sandbox plan sends messages through Telegram or a custom webhook only, not Slack. Upgrade to Maker to send through Slack.` `testActuator`'s recording fakes have no kind, so it doesn't. The daily message cap is enforced by the platform only.
- **cli:** a capability the plan lacks is refused with what upgrading adds: `The Sandbox plan cannot use payment. Upgrade to Maker for payment providers.` (it said `Upgrade to Maker to use providers.`), in `actuate check --platform`, `actuate deploy`, `actuate dev` and `testActuator`, as the platform now words it.
- **cli:** `PlanRules` gains two optional fields, `providerKinds` (the provider kinds a plan allows, per capability; missing means every kind) and `limits.messagesPerDay` (enforced by the platform only), both read from your account when you are logged in, so a `PlanRules` built by hand still type-checks. New export `planAllowsProvider(plan, capability, kind)`. Logged in, the `provider-missing` check counts only providers of a kind the plan allows, as the platform does: on the Sandbox, a Slack channel kept from a paid plan doesn't count for `messaging`, and the message says which kinds do.
