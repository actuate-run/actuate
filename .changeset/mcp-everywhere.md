---
"@actuate/runtime": minor
"@actuate/cli": minor
"@actuate/sdk": minor
"create-actuate": minor
---

MCP without the hosted platform: `actuate dev` and self-hosted actuators serve `POST /mcp`.

- **runtime:** `createRuntime` serves the actuator as an MCP tool over Streamable HTTP, next to `actuate_get_run`, for clients on 2026-07-28 and on 2025-11-25 and earlier. Clients with the Tasks extension follow a waiting run as a task. Receipts, tool errors and `_meta` idempotency keys have the hosted platform's shapes. It uses the tokens you already have: `ACTUATE_RUN_TOKEN` starts and reads runs, and still can't approve, answer, cancel or post events; `ACTUATE_TOKEN` can also cancel a task.
- **cli:** connect an agent to `actuate dev` with no account and no token: `claude mcp add --transport http <name> http://localhost:8787/mcp`. The banner prints the command. Only programs on your machine can use it; web pages are refused, as on the other routes.
- **cli:** `actuate check` reports steps started together (`no-parallel-steps`). `Promise.all([ctx.step.do(...), ctx.step.do(...)])` always failed at run time and is now an error; `Promise.all(items.map(...))` over `ctx.step.do`, which works for one item and fails for two, is a warning. Sleeps and waits together are fine.
- **runtime:** the error for such a step says so, instead of "Steps cannot be nested" alone.
- **create-actuate:** `AGENTS.md` mentions the local MCP endpoint, and `approve-deploy` is a new template.
