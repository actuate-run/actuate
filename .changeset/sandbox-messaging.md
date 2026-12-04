---
"@actuate/sdk": patch
"@actuate/runtime": patch
"@actuate/cli": patch
"@actuate/providers": patch
"create-actuate": patch
---

The hosted Sandbox plan can send messages.

- **cli:** the local mirror of the platform's plans follows the hosted Sandbox, which now has the `messaging` capability through Telegram and a custom webhook, up to 50 messages a day (payment and LLM stay on Maker and Agency). An actuator that declares `messaging` passes `actuate check --platform --plan sandbox` and `actuate deploy`'s checks, and `actuate dev` and `testActuator` with the Sandbox plan let `ctx.messaging` through. `PlanRules` gains `providerKinds` (the provider kinds a plan allows, per capability) and `limits.messagesPerDay` (enforced by the platform only), both read from your account when you are logged in, and there is a new `planAllowsProvider(plan, capability, kind)`. Logged in, the `provider-missing` check counts only providers of a kind the plan allows, as the platform does: on the Sandbox, a Slack channel kept from a paid plan doesn't count for `messaging`, and the message says which kinds do.
