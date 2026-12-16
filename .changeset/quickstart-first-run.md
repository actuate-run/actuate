---
"@actuate/cli": patch
"create-actuate": patch
---

Fixes from a first-run test of the quickstart.

`create-actuate`:

- `npm create actuate my-bot --template lead-intake`, without the `--`, no longer silently creates the hello starter. npm keeps `--template` for itself there; the template name is recovered from what npm passes on, with a note to add `--` next time. When it can't be told which argument is which, it stops and shows the command to run. An extra argument that is not a flag is now an error instead of being ignored.
- An unknown template name lists the templates that exist, instead of only linking to the repository. `--help` lists them too.
- `engines` is now Node.js `>=22.13` (it was `>=20`), and new projects get the same `engines` in their `package.json`: `testActuator` needs `node:sqlite`, which Node enables by default from 22.13. On an older Node, `npm create actuate` still creates the project and says what to upgrade.
- `AGENTS.md` states the deploy budget as the Limits page does: every deploy that reaches the platform counts, including one the platform refuses; a deploy that `actuate deploy` stops on its own checks uploads nothing and uses none.

`@actuate/cli`:

- Hints and help print `npx actuate ...` instead of a bare `actuate ...`, which is not on PATH in a new project: the next steps after `run`, `event`, `approve` and the rest, the fixes `doctor` suggests, error messages, and the usage line and examples of every `--help`. `init`, which runs before a project exists, is shown as `npx @actuate/cli init`.
- For a run waiting on a payment (an event named `payment.<referenceId>`), the suggested command posts `'{"status":"paid"}'`, not `'{}'`. An empty payload is not a payment, so following the old hint sent the customer a reminder.
- `actuate dev` shows in its banner when the actuator needs a capability the plan lacks, also when the Sandbox is only the default (not logged in): the run still works locally, and the banner says a deploy on that plan would be refused. It was a `deploy check` line above the banner before, easy to miss.
- `actuate dev` is quieter. `✓ actuator built` prints once at startup. Wrangler's banner (and the notices it carries), its note for AI agents about the Local Explorer API, and `Using secrets defined in .dev.vars` (which named a file `actuate dev` generates, whether or not the project has a `.dev.vars`) are left out; the banner names the project's own `.env` and `.dev.vars` when they exist. Wrangler no longer looks up `Request.cf` over the network, which printed two stack traces when offline. `actuate dev --verbose` shows Wrangler's output as it is, with its interactive keys.
- `actuate deploy --help` and the error when the local checks stop a deploy say what uses a deploy and what doesn't, and link to the rule.
