import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { context } from "esbuild";
import { CliError, describePlan, planHint, type ResolvedPlan } from "./account.js";
import { checkSource, formatDiagnostic } from "./check.js";
import { describeJsonError } from "@actuate/runtime";
import { committedSecretIssue } from "./config-secrets.js";
import { readConfigFile, formatIssue } from "./deploy.js";
import { CLI, CLI_WITHOUT_PROJECT } from "./invocation.js";
import { bundleActuator, cliResolve, describeActuator, loadActuator, ownModule, packageDir, workerBuildOptions } from "./load.js";
import { capabilityRefusal, type PlanId } from "./plans.js";
import { platformChecks } from "./platform-checks.js";

export interface DevOptions {
  file: string;
  port: number;
  cwd: string;
  /** The plan whose deploy checks and guards apply. */
  plan: ResolvedPlan;
  /** Apply the platform's guards (default true). */
  guards?: boolean;
  /** Show Wrangler's own output as it is: its banner, notes and interactive keys (default false). */
  verbose?: boolean;
}


/** Parse a .dev.vars / .env file: KEY=value lines, # comments, optional quotes. */
export function parseEnvFile(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    let value = m[2]!;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    vars[m[1]!] = value;
  }
  return vars;
}

export interface DevConfig {
  /** The configuration as the deploy checks see it; undefined when there is none. */
  config?: { value: unknown } | { error: string };
  /** What ACTUATE_CONFIG becomes; undefined leaves whatever .env or .dev.vars set. */
  text?: string;
  /** Where it came from, in order of precedence (lowest first). */
  sources: string[];
}

const DEV_VARS_SOURCE = "ACTUATE_CONFIG in .dev.vars";

/** Objects merge key by key; anything else from `over` replaces `base`. */
export function mergeConfig(base: unknown, over: unknown): unknown {
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(base) || !isObject(over)) return over;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    // defineProperty: a "__proto__" key from JSON stays a plain key instead of changing the prototype.
    Object.defineProperty(out, key, { value: Object.hasOwn(base, key) ? mergeConfig(base[key], value) : value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * The configuration `actuate dev` runs with: actuate.config.json, with ACTUATE_CONFIG from the git-ignored
 * .dev.vars (a JSON object) deep-merged over it, so local secrets stay out of the committed file. Without
 * ACTUATE_CONFIG in .dev.vars, the file alone, as before.
 */
export function devConfig(cwd: string): DevConfig {
  const file = readConfigFile(cwd);
  const devVars = join(cwd, ".dev.vars");
  const set = existsSync(devVars) ? parseEnvFile(readFileSync(devVars, "utf8")).ACTUATE_CONFIG : undefined;
  // An empty ACTUATE_CONFIG= is a placeholder, not a config.
  const local = set?.trim() ? set : undefined;
  if (local === undefined) {
    return file ? { config: file, text: readFileSync(join(cwd, "actuate.config.json"), "utf8"), sources: ["actuate.config.json"] } : { sources: [] };
  }
  let value: unknown;
  try {
    value = JSON.parse(local);
  } catch (err) {
    // Never the parser's message: it quotes the text around the error, which may be part of a secret.
    throw new CliError(`ACTUATE_CONFIG in .dev.vars ${describeJsonError(err, local)}. Write the object on one line: ACTUATE_CONFIG={"apiKey":"sk_test_..."}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CliError(`ACTUATE_CONFIG in .dev.vars must be a JSON object, like {"apiKey":"sk_test_..."}; it is merged over actuate.config.json.`);
  }
  if (file && "error" in file) throw new CliError(`${file.error}. Fix it: ACTUATE_CONFIG in .dev.vars is merged over it.`);
  const merged = file ? mergeConfig(file.value, value) : value;
  return { config: { value: merged }, text: JSON.stringify(merged), sources: file ? ["actuate.config.json", DEV_VARS_SOURCE] : [DEV_VARS_SOURCE] };
}

/** The configuration's sources, as the deploy checks name them in an error. */
export function configSourceName(sources: readonly string[]): string {
  return sources.length ? sources.join(" with ") : "actuate.config.json";
}

/**
 * The variables from .env, .dev.vars and the config, as a .dev.vars file for wrangler next to the generated
 * wrangler.json. Wrangler loads that file as secrets and prints them as "(hidden)"; "vars" in wrangler.json
 * it prints in full, config secrets and provider tokens included. Each value is quoted so wrangler's dotenv
 * parser reads it back unchanged: single quotes, else backticks, else double quotes (which it would expand
 * \n in, so only when there is no backslash). A JSON ACTUATE_CONFIG is rewritten on one line with \u0027 and
 * \u0060 for quotes, which means the same JSON.
 */
export function wranglerSecrets(vars: Record<string, string>): string {
  const lines: string[] = [];
  for (const [key, raw] of Object.entries(vars)) {
    let value = raw;
    if (key === "ACTUATE_CONFIG") {
      try {
        value = JSON.stringify(JSON.parse(raw)).replace(/'/g, "\\u0027").replace(/`/g, "\\u0060");
      } catch {
        // Not JSON: passed as written; the runtime reports it.
      }
    }
    const quote = !value.includes("'") ? "'" : !value.includes("`") ? "`" : !value.includes('"') && !value.includes("\\") ? '"' : null;
    if (!quote) throw new CliError(`${key} in .env or .dev.vars has every kind of quote (' \` "), so actuate dev can't pass it to wrangler. Remove one kind.`);
    lines.push(`${key}=${quote}${value}${quote}`);
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}

/** The banner line saying where the configuration came from, when .dev.vars contributed to it. */
export function configBannerLine(sources: readonly string[]): string | null {
  if (!sources.includes(DEV_VARS_SOURCE)) return null;
  return sources.length > 1 ? `actuate.config.json, with ${DEV_VARS_SOURCE} merged over it` : DEV_VARS_SOURCE;
}

export function wranglerConfig(meta: { name: string; cron: string[] }, vars: Record<string, string>): object {
  return {
    $schema: "https://unpkg.com/wrangler/config-schema.json",
    name: `actuate-dev-${meta.name.replace(/_/g, "-")}`,
    main: "build/worker.js",
    no_bundle: true,
    compatibility_date: "2025-09-01",
    compatibility_flags: ["nodejs_compat"],
    durable_objects: { bindings: [{ name: "ACTUATOR", class_name: "ActuatorObject" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["ActuatorObject"] }],
    ...(meta.cron.length ? { triggers: { crons: meta.cron } } : {}),
    vars,
  };
}

/** The worker `actuate dev` runs. `plan` picks the platform guards; null turns them off. */
export function devEntry(actuatorPath: string, port: number, plan: PlanId | null = null, opts: { refuseCapabilities?: boolean } = {}): string {
  return `import { createDevRuntime } from ${JSON.stringify(ownModule("dev-runtime"))};
import { consoleOwnerNotifier, devProviders } from ${JSON.stringify(cliResolve("@actuate/runtime"))};
import { providersFromEnv, parseProviderWebhookFromEnv, providerInteractionsFromEnv } from ${JSON.stringify(cliResolve("@actuate/providers"))};
import actuator from ${JSON.stringify(actuatorPath)};

// Real providers where .dev.vars selects them (ACTUATE_MESSAGING=telegram, ...); console and fake payments otherwise.
const runtime = createDevRuntime(actuator, {
  plan: ${JSON.stringify(plan)},
  refuseCapabilities: ${JSON.stringify(opts.refuseCapabilities ?? plan !== null)},
  providers: (env, publicUrl) => {
    const base = publicUrl || "http://localhost:${port}";
    return { ...devProviders(base), ...providersFromEnv(env, base) };
  },
  providerWebhook: (kind, request, env) => parseProviderWebhookFromEnv(env, kind, request),
  // Approve and Reject button clicks (Telegram, Slack, Discord), on the same /providers/<kind>/webhook.
  providerInteractions: (kind, env) => providerInteractionsFromEnv(env, kind),
  // ctx.notifyOwner prints here; the hosted platform emails the account.
  notifyOwner: () => consoleOwnerNotifier(),
});
export default runtime.worker;
export const ActuatorObject = runtime.ActuatorObject;
`;
}

/**
 * The banner's warning when the actuator needs capabilities the plan lacks, or null. For a plan someone chose, calls
 * on them fail locally as on the platform. A plan that is only the default (not logged in, no --plan) still runs them,
 * so a fresh payment template works, which is exactly when it needs saying that a deploy on that plan is refused.
 */
export function capabilityWarning(plan: ResolvedPlan, missing: readonly string[], guardsOn: boolean): string | null {
  if (!missing.length) return null;
  const what = missing.map((c) => `ctx.${c}`).join(" and ");
  if (plan.source === "default") {
    return [
      `⚠  ${capabilityRefusal(plan.plan, missing)}`,
      `   ${what} still ${missing.length === 1 ? "works" : "work"} here, because the ${plan.plan.name} plan is only the default (${plan.loggedIn ? "no plan was given" : "not logged in"}), but the platform will refuse to deploy this actuator on it.`,
      `   Develop for your plan: ${CLI} dev --plan maker, or ${CLI} login.`,
    ].join("\n");
  }
  return [
    `⚠  The ${describePlan(plan)} has no ${missing.join(" or ")}: the platform will refuse to deploy this actuator.`,
    `   ${guardsOn ? `With the guards on, calls on ${what} fail here too, with the platform's message.` : `With --no-guards, ${what} still works here, but not once deployed on this plan.`}`,
    "   Develop for another plan with --plan maker.",
  ].join("\n");
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;

/**
 * Decides, line by line, what of Wrangler's output `actuate dev` shows. Dropped: the note that it read secrets from
 * .dev.vars (that is .actuate/.dev.vars, a file actuate dev wrote, whether or not the project has one), the block it
 * prints for AI agents about its Local Explorer API, and the warning and stack trace when it can't look up
 * `Request.cf` offline (actuators don't read it). Blank lines left in a row collapse to one. Everything else,
 * the worker's own console output included, passes through. One filter per stream: it remembers the block it is in.
 */
export function wranglerOutputFilter(): (line: string) => boolean {
  let block: "agent" | "trace" | null = null;
  // In a trace: whether the error's own line ("TypeError: fetch failed") has passed. Wrangler prints it unindented.
  let traceHead = false;
  let lastBlank = false;
  return (raw) => {
    const line = raw.replace(ANSI, "");
    const text = line.trim();
    const indented = /^\s/.test(line);
    if (block === "agent" && (indented || /^(The Local Explorer API is available|Useful routes:|If the routes above)/.test(text))) return false;
    if (block === "trace") {
      if (indented && /^\w*Error\b/.test(text)) traceHead = true;
      if (!text || indented) return false;
      if (!traceHead && /^\w*Error\b/.test(text)) {
        traceHead = true;
        return false;
      }
    }
    block = null;
    if (/^Wrangler detected this dev session is running in an AI agent/.test(text)) {
      block = "agent";
      return false;
    }
    if (text.includes("Unable to fetch the `Request.cf` object")) {
      block = "trace";
      traceHead = false;
      return false;
    }
    if (/^Using secrets defined in \.dev\.vars$/.test(text)) return false;
    if (!text) {
      if (lastBlank) return false;
      lastBlank = true;
      return true;
    }
    lastBlank = false;
    return true;
  };
}

/**
 * Environment for the Wrangler that `actuate dev` starts: no usage metrics, no banner (nor the notices it carries about
 * Cloudflare's other tools), and no network lookup of `Request.cf`, which otherwise prints stack traces offline. A
 * value the developer set themselves wins. Colour is kept when our own output is a terminal, since Wrangler's is piped.
 */
export function wranglerEnv(env: NodeJS.ProcessEnv, tty: boolean): NodeJS.ProcessEnv {
  return {
    ...(tty && env.NO_COLOR === undefined && env.FORCE_COLOR === undefined ? { FORCE_COLOR: "1" } : {}),
    WRANGLER_HIDE_BANNER: "true",
    CLOUDFLARE_CF_FETCH_ENABLED: "false",
    ...env,
    WRANGLER_SEND_METRICS: "false",
  };
}

export async function dev(options: DevOptions): Promise<void> {
  const file = resolve(options.cwd, options.file);
  if (!existsSync(file)) throw new CliError(`${options.file} not found. Run \`${CLI_WITHOUT_PROJECT} init\` to create a project, or pass the actuator file.`);
  const outDir = join(options.cwd, ".actuate");
  mkdirSync(outDir, { recursive: true });

  for (const d of checkSource(options.file, readFileSync(file, "utf8"))) console.log(formatDiagnostic(d));

  const actuator = await loadActuator(file, join(outDir, "tmp"));
  const meta = describeActuator(actuator);
  // The deploy checks, as warnings: better to hear about them now than at deploy time.
  const configured = devConfig(options.cwd);
  const config = configured.config;
  const guardsOn = options.guards !== false;
  const bundleBytes = Buffer.byteLength(await bundleActuator(file));
  const defaulted = options.plan.source === "default";
  const issues = platformChecks({ metadata: meta, actuator, plan: options.plan.plan, planDefaulted: defaulted, bundleBytes, ...(config ? { config, configSource: configSourceName(configured.sources) } : {}) });
  // The committed file only (not what .dev.vars adds), as actuate check and deploy see it.
  const committedFile = readConfigFile(options.cwd);
  const committed = committedFile && "value" in committedFile ? committedSecretIssue(options.cwd, meta.configSchema, committedFile.value) : null;
  if (committed) issues.push(committed);
  const missing = meta.capabilities.filter((c) => !options.plan.plan.capabilities.includes(c as never));
  // Required capabilities the plan lacks are said once, in the banner below (capabilityWarning), not here as well.
  const refusal = missing.length ? capabilityRefusal(options.plan.plan, missing) : null;
  for (const i of issues) if (!(refusal && i.rule === "plan-capability" && i.message.startsWith(refusal))) console.log(`deploy check  ${formatIssue(i)}`);
  // Capabilities the plan lacks are refused only for a plan someone chose: a guessed Sandbox mustn't break a fresh template.
  const refuseCapabilities = guardsOn && !defaulted;
  const planWarning = capabilityWarning(options.plan, missing, refuseCapabilities);
  const vars: Record<string, string> = {};
  // The project's own files, named in the banner only when they exist.
  const envFiles = [".env", ".dev.vars"].filter((f) => existsSync(join(options.cwd, f)));
  for (const envFile of envFiles) Object.assign(vars, parseEnvFile(readFileSync(join(options.cwd, envFile), "utf8")));
  if (configured.text !== undefined) vars.ACTUATE_CONFIG = configured.text;
  delete vars.ACTUATE_DEV;

  writeFileSync(join(outDir, "entry.ts"), devEntry(file, options.port, guardsOn ? options.plan.plan.id : null, { refuseCapabilities }));
  // Everything from .env, .dev.vars and the config goes to wrangler as a secret, so its startup banner shows "(hidden)".
  writeFileSync(join(outDir, ".dev.vars"), wranglerSecrets(vars), { mode: 0o600 });
  // Local only: admin routes and webhooks work without secrets.
  writeFileSync(join(outDir, "wrangler.json"), JSON.stringify(wranglerConfig(meta, { ACTUATE_DEV: "1" }), null, 2));

  let quietBuilds = 0;
  const ctx = await context({
    ...workerBuildOptions,
    entryPoints: [join(outDir, "entry.ts")],
    outfile: join(outDir, "build", "worker.js"),
    plugins: [
      {
        name: "actuate-rebuild-log",
        setup(b) {
          b.onEnd((r) => {
            if (r.errors.length) console.error(`✗ build failed: ${r.errors.map((e) => e.text).join("; ")}`);
            // Watch mode starts with a build of its own, of what was built a moment ago: not worth a second line.
            else if (quietBuilds > 0) quietBuilds--;
            else console.log("✓ actuator built");
          });
        },
      },
    ],
  });
  await ctx.rebuild();
  quietBuilds = 1;
  await ctx.watch();

  const local = options.port === 8787 ? "--local" : `--local --port ${options.port}`;
  const guards = guardsOn ? `on, for the ${describePlan(options.plan)}. --no-guards turns them off.${planHint(options.plan) ? ` ${planHint(options.plan)}` : ""}` : "off (--no-guards)";
  console.log(`
  ${meta.name} running at http://localhost:${options.port}

  Agents (MCP):    claude mcp add --transport http ${meta.name} http://localhost:${options.port}/mcp
  Start a run:     ${CLI} run '{...}' ${local}
  Runs and rows:   ${CLI} logs [runId] ${local}
  Post an event:   ${CLI} event <key> '{}' ${local}
  Tables:          curl localhost:${options.port}/tables
  Platform guards: ${guards}
${planWarning ? `${planWarning.replace(/^/gm, "  ")}\n` : ""}${configBannerLine(configured.sources) ? `  Config:          ${configBannerLine(configured.sources)}\n` : ""}${envFiles.length ? `  Variables:       from ${envFiles.join(" and ")}, passed to the worker as secrets\n` : ""}  ${meta.capabilities.filter((c) => c !== "http").length ? `Providers not set in .dev.vars print to this console (see \`${CLI} providers\`).` : ""}
`);

  const wrangler = join(packageDir("wrangler"), "bin", "wrangler.js");
  const child = spawn(
    process.execPath,
    [wrangler, "dev", "--config", join(outDir, "wrangler.json"), "--port", String(options.port), "--persist-to", join(outDir, "state"), "--test-scheduled"],
    options.verbose
      ? { stdio: "inherit", cwd: outDir, env: { ...process.env, WRANGLER_SEND_METRICS: "false" } }
      : { stdio: ["inherit", "pipe", "pipe"], cwd: outDir, env: wranglerEnv(process.env, Boolean(process.stdout.isTTY)) },
  );
  // Wrangler's output, minus the lines about its own tooling (wranglerOutputFilter). --verbose shows it all.
  for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
    if (!from) continue;
    const keep = wranglerOutputFilter();
    createInterface({ input: from, crlfDelay: Infinity }).on("line", (line) => {
      if (keep(line)) to.write(`${line}\n`);
    });
  }
  const stop = () => {
    child.kill("SIGINT");
    void ctx.dispose();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise<void>((done) => child.on("exit", () => done()));
  await ctx.dispose();
}
