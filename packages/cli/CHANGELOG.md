# @actuate/cli

## 0.8.0

### Minor Changes

- 4296d3a: `actuate login` signs in through the browser: it shows a code and opens the dashboard, where you allow it. The page can be open on any computer, so it works over SSH, in containers and from a coding agent. It makes a Full token named after your computer, which you can revoke in Settings.

  `--token` works as before. A token piped in is still read. An API without browser sign-in gets the old prompt.

- 43632df: MCP without the hosted platform: `actuate dev` and self-hosted actuators serve `POST /mcp`.

  - **runtime:** `createRuntime` serves the actuator as an MCP tool over Streamable HTTP, next to `actuate_get_run`, for clients on 2026-07-28 and on 2025-11-25 and earlier. Clients with the Tasks extension follow a waiting run as a task. Receipts, tool errors and `_meta` idempotency keys have the hosted platform's shapes. It uses the tokens you already have: `ACTUATE_RUN_TOKEN` starts and reads runs, and still can't approve, answer, cancel or post events; `ACTUATE_TOKEN` can also cancel a task.
  - **cli:** connect an agent to `actuate dev` with no account and no token: `claude mcp add --transport http <name> http://localhost:8787/mcp`. The banner prints the command. Only programs on your machine can use it; web pages are refused, as on the other routes.
  - **cli:** `actuate check` reports steps started together (`no-parallel-steps`). `Promise.all([ctx.step.do(...), ctx.step.do(...)])` always failed at run time and is now an error; `Promise.all(items.map(...))` over `ctx.step.do`, which works for one item and fails for two, is a warning. Sleeps and waits together are fine.
  - **runtime:** the error for such a step says so, instead of "Steps cannot be nested" alone.
  - **create-actuate:** `AGENTS.md` mentions the local MCP endpoint, and `approve-deploy` is a new template.

### Patch Changes

- Updated dependencies [43632df]
  - @actuate/runtime@0.8.0
  - @actuate/sdk@0.8.0
  - create-actuate@0.8.0
  - @actuate/providers@0.8.0

## 0.7.1

### Patch Changes

- ad1883f: Fixes from a first-run test of the quickstart.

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

- Updated dependencies [ad1883f]
  - create-actuate@0.7.1
  - @actuate/sdk@0.7.1
  - @actuate/runtime@0.7.1
  - @actuate/providers@0.7.1

## 0.7.0

### Minor Changes

- 4761e19: The person deciding a wait can see what the tool was called with, beside the actuator's message, so they can check what the caller asked for and not only what the message says. By default only on the signed link's page and in the dashboard; in notifications only when the actuator asks.

  - **sdk:** new optional `showInput?: "page" | "notify" | false` on `WaitForApprovalOptions` and `WaitForInputOptions` (new type `ShowInput`). `"page"`, the default: the link's page, the approvals queue and the run's page show the input; notifications don't carry it and say "Open the link to see the input the tool was called with." `"notify"`: notifications carry it too. `false`: nowhere, as before. Any other value, `true` included, throws `ActuatorError` where the wait is called. Why notifications are opt-in: on upgrade nothing an already-deployed actuator sends to a chat or a third-party receiver gains its input; chat rooms are wider audiences than the person holding a link; `"notify"` exists for approvers who decide with chat buttons without opening the page. New optional `ApprovalPrompt.input` (new type `ApprovalPromptInput`: `text`, `value?`, `notInSchema?`), set only on Actuate's own notifications for `"notify"`.
  - **runtime:** what is shown is the run's stored input, which is what the tool was called with after the input schema check. Self-hosted (`createRuntime`, `actuate dev`, `testActuator`) that is the schema's parsed output, defaults and transforms applied. A host that stores the input before zod runs (the hosted platform) shows it before defaults and transforms, with keys the schema doesn't declare listed apart under "Not in the tool's schema (the run does not receive these)" (new `RunManagerOptions.inputSchema`, `inputSchemaShape(jsonSchema)`). It is read from the stored run and the waiting step's stored request each time, never from what the pass passes to `requestApproval`, so actuator code (on a hosted platform, an untrusted isolate) can neither fake it nor ask for `"notify"` after the fact.
  - **runtime:** a structural view, never a prefix of the JSON. What it guarantees: every top-level key is listed (up to 40 on the page, 12 in a notification, then a count); each value is shortened within its own budget (600 characters on the page; a long string ends `…"(+N characters)`); where the schema resolves (objects, `z.union`, `z.discriminatedUnion`, `.nullable()`, intersections and local `$ref`s; a discriminated union's branch is picked by the input's discriminator), declared keys come first at every level the view renders, in the schema's order, so an undeclared sibling never takes a declared key's place: at the top level the others are listed apart (always at least counted, never an empty section), in nested objects they follow a `/* not in the schema: */` mark that no input can write (it sits outside quotes). Where it doesn't hold: below the depth the view opens (3 levels on the page, 1 in a notification) values are counts; a nested object too long for its budget shows its declared keys alone, then just a count; where the schema doesn't resolve for a level (no schema, `z.record`, a non-local `$ref`), keys show as stored, unmarked. Long keys keep their start and end (`"start"…"end"(+N characters)`), and get more room where two would otherwise read the same. Notifications get a tighter view of at most 1,000 characters. Control and invisible characters (`\p{Cc}`, `\p{Cf}`, `\p{Zl}`, `\p{Zp}`: C1 controls, zero-width characters, bidi overrides, U+2028 and U+2029) are escaped as `\uXXXX` in keys and values. Each string is redacted (secret config values) before it is shortened, and only what is shown is redacted and rendered. New `approvalInputView`, `approvalInputText`, `approvalMessageText`, `withInputOnPageLine`, `inputSchemaShape`, `notInSchemaKeys`, `jsonString`, `cutText` and constants. `RunManagerOptions.inputSchema(runId)` gives the run's own schema, or `{ note }` when the host can't (a run pinned to an earlier version): the keys then show as stored, with the note.
  - **runtime:** the choice is stored once, when the wait starts, in the waiting step's request (`output_json`): only `"notify"` and `false` are written, so a default request is stored byte for byte as 0.6 stored it, and a request 0.6 stored reads as `"page"`; nothing already sent is sent again. No journal change: `JOURNAL_SCHEMA_VERSION` stays 1.
  - **runtime:** **Behaviour change:** the confirm page now shows the input to anyone holding the link, under the message, with a note to read it as data, not as instructions. `GET /approvals` and `RunManager.pendingApprovals()` entries gain `input: { text, notInSchema?, shortened }`; to bound the cost, only the first 50 entries of a call get it (`APPROVAL_QUEUE_INPUTS`), later ones carry `inputDeferred: true`. `describeLink` gains the same `input`. `ApprovalRequest` gains `showInput`, and `input` for `"notify"`: a host's own `notifyApproval` that logs or forwards the whole request now logs or forwards those. The self-hosted worker adds the "open the link" line to a messaging notification (only while the text stays within 2,000 characters, so a longer one goes as 0.6 sent it); in the `notify: "owner"` text a long message is cut about 58 characters earlier instead, to make room for the line (left out only when the links and the message's first 400 characters leave none), and for `"notify"` puts the input after the links in the `notify: "owner"` text (`approvalMessageText`: links never cut, the message keeps its first 400 characters).
  - **providers:** for `"notify"`, Telegram, Slack and Discord put the input after the links, so nothing from it appears above the real links: Telegram in a `pre` entity (no URL, @mention or /command in it is linked or notified; kept when the message is resent without buttons, and restored in the edited message after a decision), Slack in its own `rich_text_preformatted` block, never in the mrkdwn text or split across sections (so the text alone, if Slack refuses the blocks, holds none of it), Discord in a code block with `allowed_mentions: { parse: [], users: <users the text before it mentions> }`. The notifier adds the "open the link" line in `"notify"` mode too; a provider that renders the input puts it in the line's place, and every other path keeps the pointer (WhatsApp, Resend, a custom webhook's `text`, Slack's text when it is sent alone because Slack refused the blocks, a message too full for the input). The custom webhook's standard body gains `approval.input` (`text`; `value` when its JSON is at most 4,000 characters, never cut; `notInSchema`), with control and invisible characters escaped in the body, and templates gain `{{input}}` (the text). Third-party adapters that forward `options.approval` wholesale forward the input when the author chose `"notify"`. **Behaviour change:** a decided message (Telegram edit, Slack replacement, Discord update) drops only link lines before the input and keeps the input whole, a `?token=` URL inside it included; it also drops the "open the link" line.
  - **sdk:** new optional `MessagingSendOptions.mentions?: "users" | "none"`: `"none"` makes Discord notify nobody (`allowed_mentions: { parse: [] }`); other channels ignore it.
  - **runtime:** `redactSecrets` keeps a `__proto__` key as an own property of the copy (it used to be dropped, so `approval.input.value` could lose a key its text showed), without changing the copy's prototype.
  - **cli:** `actuate dev` shows the input on the link's page; a notification printed in the terminal carries the "open the link" line, or with `"notify"` the input after the links, escaped. `testActuator` passes the input schema, as self-hosted; `t.approvals` entries carry `showInput` (and `input` for `"notify"`), `t.pending()` entries carry `input`.
  - Caveats: the input is chosen by whoever called the tool (an agent, maybe steered by a customer); show it as untrusted data. On the hosted platform, `showInput` takes effect once the platform runs this release: an actuator built with this SDK but run by an older platform runtime doesn't record `showInput: false`, so after the platform updates its waiting steps read as `"page"`.

- 3ece36f: The hosted Sandbox plan can send messages.

  - **cli:** the local mirror of the platform's plans follows the hosted Sandbox, which now has the `messaging` capability through Telegram and a custom webhook, up to 50 messages a day (payment and LLM stay on Maker and Agency). **Behaviour change:** an actuator that declares `messaging` now passes `actuate check --platform --plan sandbox` (which exits 0 where it exited 1), `actuate deploy`'s checks, `actuate dev`'s guards and `testActuator(actuator, { plan: "sandbox" })`, where they refused `ctx.messaging` before.
  - **cli:** `actuate dev` with the Sandbox plan refuses a send through a messaging kind the plan doesn't allow (a Slack, WhatsApp, Discord or Resend provider in `.dev.vars`), with the platform's wording: `The Sandbox plan sends messages through Telegram or a custom webhook only, not Slack. Upgrade to Maker to send through Slack.` `testActuator`'s recording fakes have no kind, so it doesn't. The daily message cap is enforced by the platform only.
  - **cli:** a capability the plan lacks is refused with what upgrading adds: `The Sandbox plan cannot use payment. Upgrade to Maker for payment providers.` (it said `Upgrade to Maker to use providers.`), in `actuate check --platform`, `actuate deploy`, `actuate dev` and `testActuator`, as the platform now words it.
  - **cli:** `PlanRules` gains two optional fields, `providerKinds` (the provider kinds a plan allows, per capability; missing means every kind) and `limits.messagesPerDay` (enforced by the platform only), both read from your account when you are logged in, so a `PlanRules` built by hand still type-checks. New export `planAllowsProvider(plan, capability, kind)`. Logged in, the `provider-missing` check counts only providers of a kind the plan allows, as the platform does: on the Sandbox, a Slack channel kept from a paid plan doesn't count for `messaging`, and the message says which kinds do.

### Patch Changes

- Updated dependencies [4761e19]
- Updated dependencies [3ece36f]
  - @actuate/sdk@0.7.0
  - @actuate/runtime@0.7.0
  - @actuate/providers@0.7.0
  - create-actuate@0.7.0

## 0.6.0

### Minor Changes

- 23725dc: Errors a caller can act on, `ctx.payment.refund` always callable, a version on the journal, and a compatibility policy.

  - **sdk:** new `ToolError(code, message, { retryable, details })`. Throwing it fails the run with an error that carries the code (upper-case letters, digits and underscores, starting with a letter, at most 64 characters; anything else throws a `TypeError` where the error is made), whether the caller may make the same call again later (`retryable`, default `false`), and small JSON details (at most 4,096 characters of JSON, `TOOL_ERROR_MAX_DETAILS`; larger or unserialisable details are left out). Thrown in a step, it fails the step at once: the step's `retries` are not used, whatever `retryable` says (that is advice to the caller). New `toolErrorInfo(err)` and `isNonRetryable(err)`, which go by shape and name as well as class, so they hold for an error from another copy of the SDK and for a step's failure met again on replay. Across Workers RPC an error keeps its name and properties only from compatibility date 2026-04-21 (`enhanced_error_serialization`); before that it arrives as a plain `Error`.
  - **sdk:** `ctx.payment.refund` is always there: `ctx.payment` is now a `PaymentClient` (`Required<PaymentProvider>`), so `ctx.payment.refund!(...)` can be written `ctx.payment.refund(...)` (the `!` still compiles). `PaymentProvider.refund` stays optional for adapters. New `Clients` type (what `ctx` holds per capability). New `NotSupportedError(provider, operation)`, a `NonRetryableError`.
  - **runtime:** a run that failed with a `ToolError` is stored and read with `error.code`, `error.retryable` and `error.details` (`SerializedError` gains the three optional fields); secret config values in the message and details are redacted like any error, and a code that itself held a secret is stored as `REDACTED`. Other errors are unchanged: a `code` property on an ordinary `Error` is not copied.
  - **runtime:** a failed step remembers what kind of error failed it (new column `_actuate_steps.error_json`, `StepRow.error_json`: the error's name, and a `ToolError`'s code, retryable flag and details). **Behaviour change:** when a replay reaches that step again, the `StepFailedError` it throws has the original error's `name` (it used to be `StepFailedError` always) and, for a `ToolError`, its `code`, `retryable` and `details`. So an actuator that catches a step's failure, waits or sleeps, and then looks at `err.name` or `toolErrorInfo(err)` takes the same branch on every pass, and a `ToolError` thrown again after clean-up keeps its code. It is still an instance of `StepFailedError`, not of the original class: check the name or the code, not `instanceof`. Steps that failed before 0.6 replay as before.
  - **runtime:** `ctx.payment.refund` is defined whatever the adapter: on one that leaves `refund` out, calling it throws `NotSupportedError`. **Behaviour change:** code that tested `if (!ctx.payment.refund)` or called `ctx.payment.refund?.(...)` to detect a provider without refunds no longer takes that branch under this runtime, `actuate dev` and `actuate test`. It never did on the hosted platform, where `refund` was always defined and threw. Catch the error and check `err.name === "NotSupportedError"` instead. This also applies to runs already sleeping or waiting when you upgrade: a run that took the "no refunds" branch on 0.5 takes the other one when it next replays, and may fail there. Only custom adapters without a `refund` method are affected (every built-in payment adapter defines it); let such runs finish before upgrading, or give the adapter a `refund` that throws. A context built by hand in your own tests needs a `refund` on its payment mock to type-check. A `NotSupportedError` also no longer uses a step's retries.
  - **runtime:** the journal has a version. New table `_actuate_meta` holds `schema_version` (`JOURNAL_SCHEMA_VERSION`, now 1). Databases from 0.1 to 0.5 are upgraded and stamped when first opened; runs that were sleeping or waiting carry on. A database stamped by a newer runtime is refused with the new `JournalVersionError` before anything is created or altered (runtimes before 0.6 never check). `createRuntime` sets the wake-up alarm again when it opens a database and finds none, so runs whose alarm was dropped while a refused runtime was deployed wake once the actuator is next called (`RunManager.ensureWake()` for other hosts). Opening a stamped database runs two statements, where every open used to run the whole schema. New `journalSchemaVersion(sql)`.
  - **providers:** `NotSupportedError` is now the SDK's class, re-exported (same name and message; `instanceof NonRetryableError` is now true).
  - **cli:** `actuate run` and `actuate logs` lead a failed run's error with its code, add "(retryable)" when it is, and print its details on the next line.
  - **sdk:** `LlmProvider` is marked `@experimental`: the `llm` capability is outside the compatibility policy until it has tool calls, structured output and streaming.
  - New `COMPATIBILITY.md`: what is stable from 1.0 (the actuator contract, run semantics, the journal, the runtime HTTP API, the CLI), what is not (`llm`, the host API exported from `@actuate/runtime`, the adapter contract, the journal's tables), which changes count as additions, and how deprecations work. `@actuate/sdk` gains its own tests, one of which holds the list of exported names.

### Patch Changes

- Updated dependencies [23725dc]
  - @actuate/sdk@0.6.0
  - @actuate/runtime@0.6.0
  - @actuate/providers@0.6.0
  - create-actuate@0.6.0

## 0.5.0

### Minor Changes

- 9b569d3: Approve and Reject buttons in Telegram, Slack and Discord, approvals decided by a custom webhook's receiver, and the runtime and provider contract they run on.

  - **sdk:** `ApprovalPrompt.buttons?: { route, nonce }` is set on approval notifications (never questions) when the runtime made a button nonce, for providers that render buttons. `ApprovalResult.via` gains `"chat"`, with a verified `by`: `<channel>:<user id>`, plus ` (<display name>)` when the provider gives one (the ID is checked by the provider's signature, the name is whatever the person set). New types for provider adapters and runtimes: `ProviderReply`, `ButtonActor`, `ButtonClick`, `ClickOutcome` and `ProviderInteractions`.
  - **sdk:** `notify` on `waitForApproval` and `waitForInput` also takes `{ to, channel }` (new `Notify` type), which sends through that messaging channel when several are configured. `"owner"` stays a reserved string, and `{ to: "owner" }` is refused, like any malformed `notify`: the call throws. A named channel that isn't configured always fails delivery, even when only one provider is configured: it is logged on the run as a delivery error, and the step still waits. **Behaviour change:** the same goes for `ctx.messaging.send(to, text, { channel })`, which used to send through the only configured provider whatever `channel` said, and now rejects, so a recipient meant for one channel never goes out through another.
  - **providers:** `ProviderDefinition` gains the optional `parseInteraction`, `isApprover`, `respondInteraction` and `routeHint` for chat providers that take button clicks; a provider takes clicks only with the first three. The contract has the one implementation of the button payload, `encodeButtonPayload` / `parseButtonPayload` (`ap1:<route>:<nonce>:<a|r>`, strict, at most 47 bytes, within Telegram's 64), and shared helpers: `parseApprovers` / `isListedApprover` / `formatApprovers` / `approversCredentialField` for an `approvers` credential (IDs separated by spaces or commas, `role:<id>` where the provider has roles, at most 100 entries, `MAX_APPROVERS`), `clickOutcomeText` (a click on a step decided in the dashboard, through the API or with a link reads "Already approved in the dashboard" and the like, never naming who decided), `withoutLinkLines` and `decidedMessageText` for what the clicker sees, and `jsonReply` / `textReply`. `providerInteractions(definition, credentials)` and `providerInteractionsFromEnv(env, kind)` bind a provider's click handling for a runtime. An approver list restricts buttons only: the signed links stay in every message and still work for whoever holds them.
  - **runtime:** a new `_actuate_approval_buttons` table (existing databases get it the first time a `RunManager` opens them) holds one random 96-bit nonce per approval that notifies someone (not `notify: "owner"`), and the kind of the messaging provider that delivered it, when `RunManagerOptions.buttonRoute` is set (`"local"` self-hosted, `LOCAL_BUTTON_ROUTE`). The nonce goes to the notifier as `ApprovalRequest.buttons` and nowhere else: not in run logs (a notifier error that quotes it has it replaced by `[nonce]`), step outputs, receipts or anything a run token reads, and actuator code can neither send `approval` (the runtime drops it) nor read the table. `ApprovalRequest.channel` carries `notify`'s channel. `pruneRuns` removes a run's nonces with it, and expired ones.
  - **runtime:** new `RunManager.bindButtonKind(nonce, kind)`: once the notifier's send succeeds, it records which provider delivered the buttons (`buttonKindOfChannel(receipt.channel)`; the self-hosted worker does this), once per nonce. New `RunManager.decideByButton(nonce, action, { by, kind })`: synchronous, it checks that `kind` (the provider that verified the click) is the one the nonce was bound to, so a nonce from a channel with a strict approver list can't be replayed through another (a custom webhook's Reply URL, say) and an unbound nonce decides nothing; then the nonce, its expiry and that the step still waits, marks the nonce used and completes the wait (`{ approved, at, by, via: "chat" }`), then sets the run due and calls `scheduleWake`, so the pass runs from the alarm and never delays the provider's reply. It returns `decided`, `already` (a second or racing click, or a step decided by a link, the dashboard or the API, with that decision and its `via`, and `by` only for a chat decision), both with the `runId` and `step`, `expired` or `unknown` (also for another provider's click). `RunManager.setButtonRoute(route)` sets or changes the route after construction, validated like the option. New `chatApproverLabel`, `clickOutcome`, `buttonKindOfChannel`, `isButtonKind`, `newButtonNonce`, `isButtonRoute`, `isButtonNonce`, `notifyTarget` and the `ButtonDecision` type.
  - **runtime:** `createRuntime` takes `providerInteractions: (kind, env) => ProviderInteractions | null`. `POST /providers/:kind/webhook` asks the provider's `parseInteraction` first: a reply goes back verbatim; a click is checked for the `"local"` route and the approver list, decided, answered with `respondInteraction`, and its follow-up runs in `waitUntil` (if `respondInteraction` throws once the click is decided, the answer is an empty 200 and the decision stands); anything else falls through to `providerWebhook`, whose `{ reply }` may now be a `ProviderReply` (status, content type, body) as well as a string.
  - **providers:** the custom webhook's receiver can decide approvals. With a signing secret, an approval's standard body gains `approval.decide: { approve, reject, url }` (two `ap1:` payloads and the Reply URL), and templates gain `{{approvePayload}}` / `{{rejectPayload}}` (empty otherwise); the links stay. The receiver POSTs `{ "decision": "<payload>", "by": { "id", "name"? } }` to the Reply URL with the reply auth (Bearer secret or Standard Webhooks signature), and gets JSON back: `{ status, decision?, by?, at?, message }` (`decided`, `already`, `expired`, `unknown`, `not-approver`, `foreign`; `by` only for a chat decision), or 400 `{ "status": "invalid", message }` for a bad payload or `by` (`id` 1-64 characters, no spaces or commas; `name` at most 60, so `ApprovalResult.by` holds both uncut). The run resumes with `via: "chat"` and `by: "custom-webhook:<id> (<name>)"`. `by` is asserted by the receiver: Actuate verifies the secret, not the person. New optional credential `approvers` (`CUSTOM_WEBHOOK_APPROVERS`): the `by.id` values allowed to decide this way. A body without `decision` is still an ordinary reply.
  - **providers:** Telegram approval buttons. With `webhookSecretToken` and a button nonce, approvals get Approve and Reject callback buttons; otherwise URL buttons to the confirm pages (only for `http(s)` links on a public host, so not under `actuate dev` on `localhost`), and questions get an Answer URL button. The text keeps its links. Clicks arrive on the bot's webhook, checked against `X-Telegram-Bot-Api-Secret-Token` (401 otherwise), and are answered in the webhook response with `answerCallbackQuery`; a deciding click then edits the message with `editMessageText` (links and buttons removed, "Approved by … at 14:02 UTC"). Other callback queries get a bare `answerCallbackQuery`. New optional credential `approvers` (`TELEGRAM_APPROVERS`): numeric user IDs. `webhookSecretToken` is now checked against Telegram's rule (1-256 characters of `A-Z a-z 0-9 _ -`). Self-hosted, register the webhook at the actuator's `/providers/telegram/webhook` with `secret_token` and `allowed_updates=["message","callback_query"]`.
  - **providers:** Slack approval buttons. Approvals and questions go out as Block Kit, with `text` (links included) as the fallback. With the new optional `signingSecret` (`SLACK_SIGNING_SECRET`) and a button nonce, Approve and Reject are interactive; otherwise they are URL buttons to the confirm pages, and questions get an Answer URL button. Clicks are verified by `X-Slack-Signature` (v0 HMAC-SHA256, 5-minute window, 401 otherwise) and answered with an empty 200; a follow-up to the click's `response_url` then replaces the message for a decision (links and buttons removed) or posts an ephemeral note to the clicker. If Slack refuses the blocks (`invalid_blocks`, `invalid_blocks_format` or `msg_blocks_too_long`), the text goes alone, once. New optional credential `approvers` (`SLACK_APPROVERS`): member IDs. Self-hosted, set the app's Interactivity Request URL to the actuator's `/providers/slack/webhook`.
  - **providers:** Discord approval buttons. With a bot token and the new optional `publicKey` (`DISCORD_PUBLIC_KEY`, the application's public key), approvals get interactive Approve and Reject buttons; otherwise (no public key, or a channel webhook) link buttons to the confirm pages when every link is at most 512 characters, else text only, and questions get an Answer link button under the same rule. Interactions are verified by Ed25519 `X-Signature-Ed25519` (WebCrypto, 5-minute window, 401 otherwise), a PING gets its PONG, and a click is answered with type 7 (`UPDATE_MESSAGE`, links and buttons removed) for a decision or an ephemeral type 4 otherwise; other interactions of the application get a polite ephemeral reply. New optional credential `approvers` (`DISCORD_APPROVERS`): user IDs and `role:<id>` entries. Self-hosted, set the application's Interactions Endpoint URL to the actuator's `/providers/discord/webhook`.
  - **providers:** `parseProviderWebhookFromEnv` returns null (so `{ ignored: true }`) for a configured provider that takes no webhooks of its own, such as Slack and Discord, instead of a 401; a provider that isn't configured is still a 401.
  - **cli:** `actuate dev` wires `providerInteractionsFromEnv`, so a chat provider configured in `.dev.vars` takes button clicks on its webhook.

- 42d5134: Run keys derived from input fields, approval links for the owner, approval cards for custom webhooks, and the MCP tool entry in `actuate deploy --dry-run`.

  - **sdk:** new `idempotencyKey: readonly string[]` on `defineActuator`: the input fields that say which request a call is, e.g. `["orderId"]`. A call over MCP or the run API that sends no idempotency key of its own gets one derived from those fields' values, so a retried tool call returns the first call's run instead of starting a second one. It matches a run with the same values that is still running or waiting, or that completed in the last 24 hours; a failed or cancelled run never matches, so the call can be tried again. A key the caller sends (MCP `_meta["run.actuate/idempotencyKey"]`, the `Idempotency-Key` header) takes its place and works exactly as before: send a new one to force a new run. Cron runs and webhooks never get a derived key. The key is computed from the input as sent, before zod's defaults, coercion and transforms, so `"A-1"` and `"a-1"` are different orders. `defineActuator` throws when a name is not a top-level field of the input schema, when the field is not a string, number, integer or boolean (an enum or literal of those is fine), and for an empty or repeated list. Declaring it also marks the MCP tool idempotent (`idempotentHint: true`) unless `hints.idempotent` is `false`.
  - **sdk:** `notify: "owner"` on `waitForApproval` and `waitForInput` sends the signed links to the actuator's owner, the way `ctx.notifyOwner` reaches them, with no messaging provider needed. On the hosted platform that is the account email, and the alert channel when it is Telegram, Slack, Discord or email (never a custom webhook, which may be another agent); self-hosted, the `notifyOwner` notifier given to `createRuntime`, else the worker's console; under `actuate dev`, the terminal. When the links can't go out (a daily cap reached) the step still waits, the request is in the approval queue, and the run's log gets a `warn` line. **"owner" is now a reserved `notify` value:** it is no longer passed to the messaging provider, so a messaging recipient (a custom-webhook recipient string, say) literally named "owner" can't be used for approvals any more. New `NOTIFY_OWNER` constant.
  - **runtime:** new `deriveInputKey(fields, input)` (`input:<SHA-256 hex>` of the canonical JSON array of the fields' values, in declared order; no key when the input lacks one of the fields), `inputKeyMaterial`, `triggerDerivesInputKey(triggerKind)`, `INPUT_KEY_PREFIX` and `INPUT_KEY_COMPLETED_TTL_MS`. `RunManager.start` takes `inputKey`, stored in a new `_actuate_runs.input_key` column with its own unique index and matched as described above, checked after `idempotencyKey` (both may be given). Existing databases get the column and index the first time a `RunManager` opens them. The self-hosted worker derives the key on `POST /run` when the request has no `Idempotency-Key` (or `X-GitHub-Delivery`); `/webhook` and cron never do.
  - **runtime:** `RunManagerOptions.notifyApproval` may resolve to `{ sent: false, reason }`, which is logged on the run as a `warn` line (never the links themselves). The self-hosted worker sends `notify: "owner"` requests to its `notifyOwner` notifier, keyed `approval:<runId>:<step>`, the message cut short when needed so the links always fit.
  - **sdk:** new `MessagingSendOptions.approval?: ApprovalPrompt` (`kind: "approval" | "input"`, `actuator`, `step`, `message?`, `approveUrl?`, `rejectUrl?`, `answerUrl?`, `expiresAt` in epoch ms). Only Actuate's approval and input notifications set it, so a provider can render the request (a card with link buttons); providers that don't know it ignore it, and the text still carries the links. The runtime removes it from sends made through `ctx.messaging`, so actuator code can't fake an approval card.
  - **runtime:** the self-hosted worker's approval and input notifications set `approval` on the messaging send. A waitForInput notification's subject is now "Input needed: <actuator>".
  - **providers:** the custom webhook's `standard` body carries an `approval` object on approval and input requests (`kind`, `actuator`, `step`, `message`, `approveUrl` and `rejectUrl` or `answerUrl`, and `expiresAt` in ISO 8601); `text` keeps the links. New template placeholders `{{approveUrl}}`, `{{rejectUrl}}`, `{{answerUrl}}` and `{{expiresAt}}` (empty on ordinary messages), and a new optional credential field `approvalTemplate` ("Approval JSON template", `CUSTOM_WEBHOOK_APPROVAL_TEMPLATE`), validated like the JSON template and used for approval requests only; questions (`waitForInput`) use the body format, whose `approval` object (standard) or `{{answerUrl}}` (template) carries the answer link. The README has presets for a Microsoft Teams Adaptive Card and a Google Chat card with Approve and Reject link buttons, which open Actuate's confirm page. Test the Google Chat one in your space first: Google doesn't document `cardsV2` for incoming webhooks.
  - **runtime:** new `mcpToolEntry(metadata)`: an actuator's MCP `tools/list` entry (name, title, description, input and output schemas, explicit annotations), as the hosted platform serves it.
  - **cli:** `actuate deploy --dry-run` prints the MCP tool entry agents will see after the metadata (`mcpTool` in `--json`). The deploy metadata includes `idempotencyKey` when one is declared.
  - **cli:** new deploy check `idempotency-key`: every `idempotencyKey` field must be required in the input schema (not optional, no default), top-level, and a string, number, integer or boolean. The `cron-input` warning now also says when an actuator with cron declares `idempotencyKey`, since cron runs never use it.
  - **cli:** `testActuator().start()` derives the run key the same way for "api" (the default) and "mcp" runs started without an `idempotencyKey`.

### Patch Changes

- Updated dependencies [9b569d3]
- Updated dependencies [a1790d9]
- Updated dependencies [42d5134]
  - @actuate/sdk@0.5.0
  - @actuate/runtime@0.5.0
  - @actuate/providers@0.5.0
  - create-actuate@0.5.0

## 0.4.1

### Patch Changes

- bb8c52d: - **sdk:** `Trigger` declares `agent?: { id: string; name: string }`, the API token or MCP connection that started the run (its ID and name, never the token). The hosted platform sets it for runs started with an API token or over MCP; it is absent for webhooks, cron and the open-source runtime. Code that read it with a cast, `(ctx.trigger as { agent?: ... }).agent`, can use `ctx.trigger.agent` directly.
  - **cli:** the deploy checks (`actuate check --platform`, `actuate deploy`, `actuate dev`, `actuate doctor`) warn when a `secret()` field has a default that redaction can't hide: a boolean, or a value shorter than 6 characters (rule `secret-default-not-redacted`). A default on a non-secret parent object counts for the secret fields it sets.
  - **cli:** `testActuator` takes `redactSecrets: true` to redact `secret()` config values the way the platform and `actuate dev` do: run output, step results, logs, errors and `t.ownerNotifications` show `[secret]`, while replays still see the real value. It is off by default, so existing tests keep asserting on real values.
- Updated dependencies [bb8c52d]
  - @actuate/sdk@0.4.1
  - @actuate/providers@0.4.1
  - @actuate/runtime@0.4.1
  - create-actuate@0.4.1

## 0.4.0

### Minor Changes

- ebf7434: Secret config fields.

  - **sdk:** new `secret(schema)` marks a config field as secret (`apiKey: secret(z.string())`; the same as `.meta({ writeOnly: true })`, so its JSON Schema gets `"writeOnly": true`). It works on fields inside nested objects and arrays, and with `.optional()`, `.nullable()` and `.default()`.
  - **runtime:** the values of secret fields become `[secret]` in run logs, run and step errors (as they are written), and in everything the runtime serves: `POST /run`, `GET /runs`, `GET /runs/:id` (output, steps, logs), the approval queue and approval pages, and approval messages sent to an approver. Stored step results keep the real value, so replays still see it. Numbers are redacted too (as their digits); values shorter than 6 characters and booleans are not. A secret is also caught JSON-escaped (once or twice) and URL- or form-encoded; base64 and other encodings are not. Overlapping secrets are replaced as one span. Self-hosted and under `actuate dev`, this works from the config schema and `ACTUATE_CONFIG` with nothing to set up.
  - **runtime:** new `collectSecrets(configJsonSchema, config)`, `redactSecrets(value, secrets)`, `secretFields(configJsonSchema, config)`, `secretPaths(configJsonSchema)`, `omitSecrets(configJsonSchema, config)` and `mergeSecrets(...lists)`, which work on plain JSON Schema. `secretPaths` lists every secret field the schema declares, set or not: keys joined with dots, `[]` for each array element, `*` for each record value (`apiKey`, `slack.botToken`, `webhooks[].secret`, `keys.*`). `RunManager` takes a `secrets: () => readonly string[]` option and applies the redaction itself; its new `redact(value)` method applies it to anything else. Known limits: reads are redacted with the secrets configured now, so output stored before a key rotation shows the old key, and `/tables` (the actuator's own data) is not redacted.
  - **runtime:** a malformed `ACTUATE_CONFIG` is reported as "not valid JSON" with its line and column, never with the parser's message (which quotes the text around the error). An error a config schema's transform or refine throws is redacted with the raw config's secrets; when a custom `config(env)` throws, or the schema has no JSON Schema, only the error's name is given (the full error goes to the worker's logs). These messages are served on `GET /` and become every run's error, so agent tokens can read them. New `describeJsonError(err, text)`. The CLI reports a malformed `actuate.config.json` the same way.
  - **cli:** when the deployed version already runs the same code, `actuate deploy` compares `actuate.config.json` with the deployed configuration without the secret fields (the platform shows them as `null`), and always sends a file that mentions a secret field (a value, or `""` / `[]` / `null` to clear it). A file that leaves a secret out never clears it. When it updates only the configuration, it prints the platform's warnings too (such as secrets dropped from a list whose length changed), and includes them in `--json` output.

  `ctx.notifyOwner`: message the actuator's owner.

  - **sdk:** new `ctx.notifyOwner(text, { subject })` on every actuator, no capability to declare. On the hosted platform it emails the account (and the account's alert channel, when one is set up); under `actuate dev` it prints the message in the terminal. Call it inside `ctx.step.do`: each message gets an idempotency key derived from the step's, `<runId>:<step>:notifyOwner:<n>`, where `n` counts that step attempt's `notifyOwner` calls from 0, so a retried step does not send it twice. `text` is 1 to 4,000 characters and `subject` one line of at most 200. It resolves to `{ sent, reason? }`: a message the notifier refuses (a daily cap reached) resolves to `{ sent: false, reason }`, with the reason logged as a `warn` line, instead of throwing. New types `NotifyOwnerOptions`, `NotifyOwnerResult`, `OwnerNotification` and `OwnerNotifier`. **Type change:** `notifyOwner` is a new required member of `BaseContext`, so code that builds a `BaseContext` itself (a hand-rolled test context) must add it. Known limit, as for provider calls' keys: the per-attempt counter is kept with the running step, which steps run concurrently would share.
  - **runtime:** `executePass` takes an `owner` notifier, and `createRuntime` a `notifyOwner: (env) => OwnerNotifier` option (secret config values are redacted before it sees a message). Without one, the message is written to the run's log as an `info` line and the call resolves to `{ sent: false, reason }`. New `consoleOwnerNotifier()`, which `actuate dev` uses.
  - **cli:** `@actuate/cli/testing` records messages in `t.ownerNotifications`.
  - **cli:** `actuate check` reports `ctx.notifyOwner()` outside `ctx.step.do` as an error (`no-notify-outside-step`).

  Committed secrets.

  - **cli:** `actuate check`, `actuate deploy` (and `check --platform`, `deploy --dry-run`) and, once at startup, `actuate dev` warn when `actuate.config.json` sets a value for a secret field and git would commit the file (inside a git work tree, not ignored). The warning names the fields and says to set them in the dashboard (Config tab) and leave them out of the file (the platform keeps a stored secret when the file omits it), and, for `actuate dev`, to put them in `.dev.vars` as `ACTUATE_CONFIG`. It is a warning, never an error, and it is in `--json` output too (rule `config-secret`). Outside a git repository, or without git, nothing is said.
  - **cli:** `actuate dev` takes local secrets from the git-ignored `.dev.vars`: an `ACTUATE_CONFIG` there (a JSON object) is deep-merged over `actuate.config.json` (objects merge, anything else from `.dev.vars` wins), and the banner says the config came from both. Invalid JSON there stops `actuate dev` with a clear error (its position, not its text); an empty `ACTUATE_CONFIG=` is ignored. Without it, nothing changes. A merged config that fails validation is reported with both sources named. The committed-secret warning suggests it.
  - **cli:** `actuate dev` hands every value from `.env`, `.dev.vars` and the config to wrangler as a secret (a generated `.actuate/.dev.vars`), so wrangler's startup banner shows them as `(hidden)` instead of printing them.
  - **cli:** the deploy checks refuse actuator names starting with `actuate_`, which the hosted platform keeps for its built-in MCP tools (`actuate_get_run`, `actuate_list_runs`, `actuate_cancel_run`). Self-hosted actuators may still use them; `defineActuator` is unchanged.
  - **cli:** `@actuate/cli/testing` does not redact secret config values, so tests can assert on the real ones.
  - **create-actuate:** the starter's `AGENTS.md` says to mark API keys with `secret()` and set them in the dashboard.

### Patch Changes

- Updated dependencies [ebf7434]
  - @actuate/sdk@0.4.0
  - @actuate/runtime@0.4.0
  - create-actuate@0.4.0
  - @actuate/providers@0.4.0

## 0.3.0

### Minor Changes

- f6ad391: Catch what would fail on the hosted platform before you deploy, and test actuators without hand-rolled harnesses.

  - **cli:** new `actuate test`. It finds `*.test.ts` / `*.spec.ts` files and runs them with the project's Vitest if they import it, otherwise with `node --test`, TypeScript included, no setup needed. `--watch`, `--grep`, `--plan`.
  - **cli:** new `@actuate/cli/testing`. `testActuator(actuator)` runs the real engine on `node:sqlite` with a clock you move (`t.advance("1 day")` fires every alarm on the way, and `Date.now()` follows it). It has recording fakes for messaging, payment, LLM and HTTP (behind the real `http.allow` check), `t.approve()` / `t.reject()` / `t.answer()` through the signed links, `t.event()`, `t.pay()`, `t.cron()`, `t.rows(table)`, and `t.usage(runId)`: passes, and rows read and written as Durable Objects bill them. The hosted platform's guards apply for a plan (Sandbox by default).
  - **cli:** `actuate check --platform` runs the hosted platform's deploy checks locally: bundle size, cron count and frequency for the plan, the cron input, `http.allow`, regexes in the input schema, capabilities on the plan, and `actuate.config.json` against the config schema. Logged in, it also checks that providers are set up, the actuator count, and the deploys left this month. `--plan sandbox|maker|agency`, or the plan of the logged-in account (`GET /v1/me`).
  - **cli:** `actuate deploy` runs those checks first and stops on errors, because a refused deploy still counts against the deploy budget (`--force` deploys anyway). When the deployed version already runs the same code, it updates only the configuration (no deploy used), or does nothing. It also says how many deploys you've used this month. `--dry-run` runs the checks too, and exits 1 when they fail; `--json` prints a result for scripts.
  - **cli:** `actuate dev` applies the hosted platform's guards for a plan, with the platform's messages: per-pass limits on statements, steps, rows, HTTP requests and wall time; 1 MiB step results; the SQL the platform refuses; the plan's longest wait and passes per run. `--plan`, and `--no-guards` to turn them off. It also prints the deploy checks as warnings at startup.
  - **cli:** under `actuate dev`, run records carry `usage` (rows read and written, journal included, from Cloudflare's own counters), and `actuate run --local` and `actuate logs --local` show it. Reads made to answer `actuate logs` aren't counted.
  - **cli:** new `actuate event`, `approve`, `reject`, `answer` and `cancel` for moving a waiting run on, locally (`--local`) or on the deployed actuator. New `actuate doctor` checks Node, the project, the SDK version, the deploy checks, providers in `.dev.vars`, `.gitignore` and login.
  - **cli:** `actuate run` and `actuate logs <runId>` print a summary (status, passes, rows, steps, output or error) with the command that moves a waiting run on; `--json` prints the raw record, as `actuate run` used to by default. `actuate logs` takes `--status` and `--limit`. `actuate run` takes `--idempotency-key`.
  - **cli:** every command has `--help` with examples. Unknown commands and options exit 2, with a suggestion. `run` and `logs <runId>` exit 1 for a run that ended `FAILED`. `actuate login` checks the token and refuses agent (run-scoped) tokens. Errors suggest a next step, for example when `actuate dev` isn't running. An `actuate.config.json` that isn't valid JSON is now an error instead of being skipped silently. `actuate --help` starts in about 40 ms (it no longer loads TypeScript).
  - **runtime:** new `meteredNodeSqlite(db, { onStatement })`, `nodeSqlite` with a meter of the rows Durable Objects would bill. Rows written match Cloudflare's counts for the journal; full table scans count the whole table. New `checkActuatorSql(sql, params)`, which refuses what the hosted platform refuses.
  - **create-actuate:** the hello starter includes `actuator.test.ts` (node:test with `@actuate/cli/testing`), an `AGENTS.md` for coding agents, and the scripts `test` (`actuate test`) and `check` (`actuate check --platform`). It also fetches a template's own `actuator.test.ts` when there is one.

### Patch Changes

- 45b67c8: Fixes and polish after trying every command and porting the templates to `@actuate/cli/testing`.

  - **cli:** `actuate dev` and `actuate test` now ask the account for its plan (`GET /v1/me`, 3 s timeout) when logged in, as `check` and `deploy` do, and fall back to the plan saved at login. Every command says exactly where the plan came from, e.g. "Sandbox plan (the default: not logged in)". New `--offline` on `check`, `dev` and `test` skips the API, as on `doctor`.
  - **cli:** when no plan was chosen (not logged in, no `--plan`), the plan's own rules (capabilities, cron limits) are warnings, not errors. A fresh project made from a template that uses messaging, payment or an LLM passes `npm run check`. With a plan you chose, they stay errors.
  - **cli:** `actuate dev` warns loudly at startup when the plan lacks a capability the actuator needs. With a chosen plan and the guards on, calls on that capability fail with the platform's message; an optional one is undefined, as on the platform. It also checks the bundle size at startup.
  - **cli:** with `--json`, every command prints one JSON object on stdout, failures included (`{ ok: false, error, ... }`, with the issues or diagnostics that stopped a deploy), and exits non-zero. `check` and `deploy` results carry `ok`. `run --json` always prints the run record `POST /run` returned.
  - **cli:** `actuate test` prints its "Platform guards" line once, only when tests run, and says a test can pick its own plan. It runs the project's node:test files even when Vitest-only files can't run (they are reported as skipped, exit 1). It runs `actuator.ts`'s deploy checks alongside the tests and reports them after, only when they find something (`--no-checks` to skip). `--watch` handles projects that mix Vitest and node:test. `--pass-with-no-tests` exits 0 when there are none; without it, no tests is exit 1, so an empty suite doesn't pass CI.
  - **cli:** `check --plan` implies `--platform`. Numbers in CLI output are formatted consistently (2,000). The platform's own messages stay word for word.
  - **cli:** `actuate check` knows `ctx.db.batch` and `commitWithStep`. Write statements in a `ctx.db.batch([...])` outside a step are warnings, like `ctx.db.query` writes, and `ctx.db.commitWithStep()` outside a step is an error.
  - **cli (testing):** `t.rows()` and `t.query()` return plain objects, so `node:assert/strict` compares them as written. `t.followLink(url)` follows a signed link and returns `{ ok, reason }`, for testing refusals; `approve()`, `reject()` and `answer()` still throw with what is waiting. `t.run(runId).output` is typed from the actuator (or `t.run<T>()`). `t.approvals[i].message` is always a string. The payment fake deduplicates bills and refunds by idempotency key.

- Updated dependencies [f6ad391]
- Updated dependencies [b9ea870]
  - @actuate/runtime@0.3.0
  - create-actuate@0.3.0
  - @actuate/sdk@0.3.0
  - @actuate/providers@0.3.0

## 0.2.0

### Patch Changes

- e06474e: Security hardening.

  - **runtime:** new `ACTUATE_RUN_TOKEN` for agents. It can describe the actuator, start runs (`POST /run`) and read a run (`GET /runs/:runId`), and nothing else: it can't approve, answer an input step, fetch approval links, post events, cancel or read tables. `ACTUATE_TOKEN` stays the owner's token for every route. Give your agent the run token, so the agent a run is gated against can't approve itself.
  - **runtime:** under `actuate dev`, routes left open because their secret is unset (the admin API and `/webhook`) now answer only requests to `localhost`, and refuse cross-site and cross-origin requests from browsers (`403`). A web page the developer has open can no longer start runs with the real providers in `.dev.vars`, fake payments through `GET /events`, or read data through DNS rebinding. Requests through a tunnel reach the public routes (`/approve`, `/providers/:kind/webhook`) as before; set `ACTUATE_TOKEN` to use the admin API through one.
  - **runtime:** `GET /events/:key` is accepted only under `actuate dev`; use `POST` elsewhere.
  - **runtime:** without `ACTUATE_PUBLIC_URL`, the origin for approval links and provider callbacks is learned only from a request made with `ACTUATE_TOKEN` (under `actuate dev`, from a request to localhost), not from whoever calls first. Set `ACTUATE_PUBLIC_URL` in production.
  - **runtime:** the approval page is sent with `Cache-Control: no-store`, `X-Frame-Options: DENY` and a restrictive Content-Security-Policy.
  - **providers:** Stripe payment events take their reference only from the `actuate_reference_id` metadata that `createBill` sets, not from `client_reference_id`, which buyers can set themselves on Payment Links and pricing tables.
  - **cli:** `actuate login` creates the credentials file as `0600` (and its folder as `0700`) from the start.
  - **cli:** `actuate login` points at the dashboard's new origin, `https://app.actuate.run/settings/tokens`.
  - **create-actuate:** `--ref` must be a plain git ref.

- Updated dependencies [e06474e]
  - @actuate/runtime@0.2.0
  - @actuate/providers@0.2.0
  - create-actuate@0.2.0
  - @actuate/sdk@0.2.0

## 0.1.2

### Patch Changes

- a678fbe: The runtime no longer lists Miniflare's internal `__miniflare_do_name` table under `/tables` in `actuate dev`, and it reads to the end any request body a route ignores, so workerd stops logging "Can't read from request stream after response has been sent". The CLI help now says MCP comes with deploying to Actuate.
- Updated dependencies [a678fbe]
  - @actuate/runtime@0.1.2
  - @actuate/sdk@0.1.2
  - @actuate/providers@0.1.2
  - create-actuate@0.1.2

## 0.1.1

### Patch Changes

- First release published from GitHub Actions, with npm provenance. No code changes since 0.1.0.
- Updated dependencies
  - @actuate/sdk@0.1.1
  - @actuate/runtime@0.1.1
  - @actuate/providers@0.1.1
  - create-actuate@0.1.1

## 0.1.0

### Minor Changes

- 62a1af6: First public release: the actuator SDK, the durable step engine for workerd, provider adapters, the `actuate` CLI and `npm create actuate`.

### Patch Changes

- Updated dependencies [62a1af6]
  - @actuate/sdk@0.1.0
  - @actuate/runtime@0.1.0
  - @actuate/providers@0.1.0
  - create-actuate@0.1.0
