import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const TEMPLATES_REPO = "actuate-run/templates";

/** The oldest Node.js a scaffolded project runs on: wrangler, which `actuate dev` runs on, needs it since 4.173. */
export const MIN_NODE = "22.19";

/**
 * The templates in the repository when this version was released. Only what an error falls back to when GitHub can't
 * be asked for the current list (offline, rate-limited): any folder there with an actuator.ts is a template.
 */
export const KNOWN_TEMPLATES: readonly string[] = [
  "approve-deploy", "approve-message", "daily-report", "deposit-reminder", "escalate-to-human", "find-missing-orders", "fix-record",
  "github-release-telegram", "lead-intake", "order-status", "pack-when-paid", "payment-reconciler", "refund-order", "schedule-follow-up", "support-escalation",
];

/**
 * The range scaffolded projects use for @actuate/sdk and @actuate/cli: this package's own
 * version, which changesets keeps equal to theirs (one "fixed" group in .changeset/config.json).
 */
export const SDK_VERSION = `^${(JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { version: string }).version}`;

export interface ScaffoldOptions {
  dir: string;
  /** Template folder name in the templates repo, or "hello" for the built-in starter. */
  template?: string;
  /** Git ref of the templates repo. Default "main". */
  ref?: string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

export const HELLO_ACTUATOR = `import { defineActuator, z } from "@actuate/sdk";

export const ConfigSchema = z.object({
  greeting: z.string().default("Hello"),
  followUpAfter: z.enum(["10 seconds", "1 hour", "1 day"]).default("10 seconds"),
});

export const InputSchema = z.object({
  name: z.string().min(1).describe("Who to greet"),
});

export default defineActuator({
  name: "hello",
  description: "Greets someone, waits, then follows up. A starting point for your own actuator.",
  config: ConfigSchema,
  input: InputSchema,
  // For MCP clients: this tool adds a row and sends nothing outside, so it isn't destructive.
  hints: { destructive: false, openWorld: false },
  async run(ctx, input, config) {
    await ctx.db.migrate([
      "CREATE TABLE greetings (run_id TEXT PRIMARY KEY, name TEXT NOT NULL, greeted_at TEXT NOT NULL)",
    ]);

    const greetedAt = await ctx.step.do("greet", async () => {
      const at = new Date().toISOString();
      await ctx.db.sql\`INSERT INTO greetings (run_id, name, greeted_at) VALUES (\${ctx.runId}, \${input.name}, \${at})\`;
      ctx.log.info(\`\${config.greeting}, \${input.name}!\`);
      return at;
    });

    // The run hibernates here. Nothing runs, and nothing is billed, until it wakes.
    await ctx.step.sleep(config.followUpAfter);

    await ctx.step.do("follow-up", () => ctx.log.info(\`Still there, \${input.name}?\`));
    return { greetedAt };
  },
});
`;

/** The hello starter's test: `actuate test` runs it with node:test, no other dependency needed. */
export const HELLO_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { testActuator } from "@actuate/cli/testing";
import actuator from "./actuator.js";

test("greets, sleeps, then follows up", async () => {
  const t = testActuator(actuator);
  const run = await t.start({ name: "Aina" });
  assert.equal(run.status, "WAITING"); // asleep until the follow-up

  await t.advance("10 seconds"); // the test clock: no real waiting
  assert.equal(t.run(run.runId).status, "COMPLETED");
  assert.deepEqual(t.rows("greetings").map((r) => r.name), ["Aina"]);
  assert.deepEqual(t.logs(run.runId).map((l) => l.message), ["Hello, Aina!", "Still there, Aina?"]);
  // A budget: fails if a change makes this run cost more passes or rows.
  assert.deepEqual(t.usage(run.runId).passes, 2);
  assert.ok(t.usage(run.runId).rowsWritten <= 20);
});

test("refuses an empty name before any code runs", async () => {
  const t = testActuator(actuator);
  await assert.rejects(t.start({ name: "" }), /name/);
});
`;

/** For coding agents (and people): the commands that check an actuator before it is deployed. */
export const AGENTS_MD = `# Working on this actuator

This is an [Actuate](https://actuate.run) actuator: \`actuator.ts\` exports \`defineActuator({ ... })\`.
\`run\` is replayed from the top after every sleep, wait and retry, so every side effect
(provider calls, fetch, database writes, Date.now(), Math.random()) goes inside \`ctx.step.do\`.

Before you call a change done:

1. \`npx actuate check --platform\`: replay safety, plus the hosted platform's deploy checks.
2. \`npx actuate test\`: the tests (\`*.test.ts\`, written with \`@actuate/cli/testing\`). Add one
   for each behaviour you change; pin passes and rows written with \`t.usage(runId)\`.
3. \`npx actuate dev\`, then \`npx actuate run '{...}' --local\` and \`npx actuate logs <runId> --local\`
   to try it by hand, or connect an agent to \`http://localhost:8787/mcp\`. Local runs get the platform's guards and show rows read and written.
4. \`npx actuate deploy --dry-run\`, and only then \`npx actuate deploy\`. Every deploy that reaches
   the platform counts against the monthly deploy budget, including one the platform refuses.
   \`deploy\` stops on its own check errors before it uploads, and that, like \`--dry-run\`, uses none.
   The rule: https://actuate.run/docs/reference/limits/#deploy-budget

Mark API keys and tokens in the config schema with \`secret(z.string())\` and set their values in the
dashboard (Config tab), not in \`actuate.config.json\`, which is committed. For \`actuate dev\`, put them
in \`.dev.vars\` (git-ignored) as \`ACTUATE_CONFIG={"apiKey":"..."}\`; it is merged over the file.

\`npx actuate <command> --help\` explains each command; \`--json\` gives machine-readable output.
Guide: https://actuate.run/docs/guides/best-practices/
`;

export function scaffoldFiles(name: string, actuatorSource: string, extra: Record<string, string> = {}): Record<string, string> {
  const pkg = {
    name,
    private: true,
    type: "module",
    engines: { node: `>=${MIN_NODE}` },
    scripts: {
      dev: "actuate dev",
      test: "actuate test",
      check: "actuate check --platform",
      deploy: "actuate deploy",
      typecheck: "tsc --noEmit",
    },
    dependencies: { "@actuate/sdk": SDK_VERSION },
    devDependencies: { "@actuate/cli": SDK_VERSION, "@types/node": "^22.10.0", typescript: "^5.9.3" },
  };
  return {
    "package.json": JSON.stringify(pkg, null, 2) + "\n",
    "tsconfig.json":
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            lib: ["ES2023", "DOM"],
          },
          include: ["*.ts"],
        },
        null,
        2,
      ) + "\n",
    ".gitignore": "node_modules/\n.actuate/\n.dev.vars\n.env\n",
    "actuate.config.json": "{}\n",
    "AGENTS.md": AGENTS_MD,
    "actuator.ts": actuatorSource,
    ...extra,
  };
}

async function fetchTemplate(template: string, ref: string, doFetch: typeof fetch): Promise<Record<string, string>> {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(template)) throw new Error(`Invalid template name "${template}"`);
  // A branch, tag or commit of the templates repo, and nothing that walks out of it ("../../other/repo/main").
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.split("/").some((part) => part === "." || part === "..")) {
    throw new Error(`Invalid git ref "${ref}"`);
  }
  const raw = (file: string) => `https://raw.githubusercontent.com/${TEMPLATES_REPO}/${ref}/${template}/${file}`;
  const res = await doFetch(raw("actuator.ts"));
  if (!res.ok) {
    const names = await templateNames(ref, doFetch);
    throw new Error(
      `Template "${template}" not found in ${TEMPLATES_REPO}@${ref} (HTTP ${res.status}).\nTemplates: ${names.join(", ")}\nWhat each one does: https://github.com/${TEMPLATES_REPO}`,
    );
  }
  const files: Record<string, string> = { "actuator.ts": await res.text() };
  // actuator.test.ts: a template's own test, written with @actuate/cli/testing.
  for (const optional of ["README.md", ".env.example", "actuate.config.json", "actuator.test.ts"]) {
    const r = await doFetch(raw(optional));
    if (r.ok) files[optional] = await r.text();
  }
  return files;
}

/**
 * The template names at `ref`: every top-level folder of the templates repository with an actuator.ts, asked of
 * GitHub in one request. Falls back to KNOWN_TEMPLATES when that fails; never throws.
 */
export async function templateNames(ref = "main", doFetch: typeof fetch = fetch): Promise<string[]> {
  try {
    const res = await doFetch(`https://api.github.com/repos/${TEMPLATES_REPO}/git/trees/${encodeURIComponent(ref)}?recursive=1`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "create-actuate" },
      signal: AbortSignal.timeout(5_000),
    });
    if (res.ok) {
      const { tree } = (await res.json()) as { tree?: Array<{ path?: string }> };
      const names = (tree ?? []).map((e) => /^([a-z0-9][a-z0-9-]*)\/actuator\.ts$/.exec(e.path ?? "")?.[1]).filter((n): n is string => Boolean(n));
      if (names.length) return names.sort();
    }
  } catch {
    // Offline, rate-limited or not JSON: the built-in list will do.
  }
  return [...KNOWN_TEMPLATES];
}

export interface CreateArgs {
  dir?: string;
  template?: string;
  ref?: string;
  help: boolean;
  /** What to tell the user about how the arguments were read, e.g. that npm took a flag for itself. */
  notes: string[];
}

const NEEDS_SEPARATOR = "npm create actuate my-bot -- --template <name>";

/**
 * Read `npm create actuate`'s arguments, including the flags npm took for itself. Without a `--` before them, npm
 * treats `--template lead-intake` as its own setting: the program gets no flag, `npm_config_template=true` in its
 * environment, and the value as one more positional. With `--template=lead-intake`, the value is in
 * `npm_config_template`. Both are recovered here, with a note, so the template asked for is the one created; when
 * it can't be told which positional is which, this throws with the command to run instead.
 */
export function parseCreateArgs(argv: readonly string[], env: Record<string, string | undefined> = {}): CreateArgs {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: { template: { type: "string", short: "t" }, ref: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  const out: CreateArgs = { help: Boolean(values.help), notes: [] };
  if (values.template) out.template = values.template;
  if (values.ref) out.ref = values.ref;
  const rest = [...positionals];
  // Flags npm took: the value itself (--template=x), or "true" with the value left among the positionals.
  const taken: Array<["template" | "ref", string]> = [];
  const template = env.npm_config_template ?? env.npm_config_t;
  if (!out.template && template) taken.push(["template", template]);
  if (!out.ref && env.npm_config_ref) taken.push(["ref", env.npm_config_ref]);
  const valueless = taken.filter(([, v]) => v === "true");
  if (valueless.length > 1 || (valueless.length === 1 && rest.length === 0) || rest.length > 1 + valueless.length) {
    if (taken.length) throw new Error(`npm took ${taken.map(([k]) => `--${k}`).join(" and ")} for itself, so create-actuate can't tell what was meant. Put -- before the flags:\n  ${NEEDS_SEPARATOR}`);
    throw new Error(`Too many arguments: ${rest.slice(1).join(" ")}. Usage: npm create actuate [dir] -- [--template <name>] [--ref <git-ref>]`);
  }
  for (const [key, value] of taken) {
    // The value follows the folder when both are there (`my-bot --template x` leaves `my-bot x`).
    out[key] = value === "true" ? rest.pop()! : value;
    out.notes.push(`npm took --${key} for itself; using ${key} "${out[key]}". Put -- before the flags next time: ${NEEDS_SEPARATOR}`);
  }
  if (rest[0] !== undefined) out.dir = rest[0];
  return out;
}

/** Create a new actuator project. Returns the absolute directory. */
export async function scaffold(options: ScaffoldOptions): Promise<string> {
  const dir = resolve(options.dir);
  const log = options.log ?? console.log;
  if (existsSync(dir) && readdirSync(dir).filter((f) => f !== ".git").length > 0) {
    throw new Error(`${dir} is not empty.`);
  }
  const template = options.template ?? "hello";
  let files: Record<string, string>;
  if (template === "hello") {
    files = scaffoldFiles(basename(dir), HELLO_ACTUATOR, { "actuator.test.ts": HELLO_TEST });
  } else {
    const fetched = await fetchTemplate(template, options.ref ?? "main", options.fetch ?? fetch);
    const { "actuator.ts": source, ...rest } = fetched;
    files = scaffoldFiles(basename(dir), source!, rest);
  }
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  log(`Created ${template} actuator in ${dir}`);
  return dir;
}
