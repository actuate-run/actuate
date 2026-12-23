import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeServer, paidProject, runCli } from "./helpers.js";
import { browserLogin, canOpenBrowser, pipedToken } from "../src/login.js";

const fixture = fileURLToPath(new URL("./fixtures/project", import.meta.url));

beforeEach(() => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(join(tmpdir(), "cli-")));
  vi.stubEnv("ACTUATE_API_TOKEN", "");
  vi.stubEnv("ACTUATE_PLAN", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("actuate (usage)", () => {
  it("prints help, per-command help with examples, and the version", async () => {
    const help = await runCli(["--help"]);
    expect(help.code).toBe(0);
    for (const c of ["init", "doctor", "dev", "test", "check", "run", "logs", "event", "approve", "reject", "answer", "cancel", "deploy", "login", "providers"]) {
      expect(help.out).toMatch(new RegExp(`^  ${c} `, "m"));
    }
    const deploy = await runCli(["deploy", "--help"]);
    expect(deploy.out).toContain("Usage: npx actuate deploy [file]");
    expect(deploy.out).toContain("--dry-run");
    expect(deploy.out).toContain("Examples\n  npx actuate deploy --dry-run");
    expect(deploy.out).toContain("ACTUATE_API_TOKEN=ak_... npx actuate deploy --json");
    // The deploy budget, as the Limits page states it: a check error here uploads nothing and uses no deploy.
    expect(deploy.out).toContain("Stops on errors, before anything is uploaded, so no deploy is used.");
    expect(deploy.out).toContain("https://actuate.run/docs/reference/limits/#deploy-budget");
    expect((await runCli(["help", "test"])).out).toContain("@actuate/cli/testing");
    expect((await runCli(["--version"])).out).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("writes every usage line and example as it has to be typed in a project: npx actuate, never a bare actuate", async () => {
    const commands = ["init", "doctor", "dev", "test", "check", "run", "logs", "event", "approve", "reject", "answer", "cancel", "deploy", "login", "providers"];
    for (const c of commands) {
      const help = (await runCli([c, "--help"])).out;
      const [usage] = help.split("\n");
      const examples = help.includes("\nExamples\n") ? help.split("\nExamples\n")[1]!.split("\n\n")[0]!.split("\n") : [];
      // init runs before a project exists, where `npx actuate` would find npm's unrelated "actuate" package.
      const prefix = c === "init" ? "npx @actuate/cli init" : `npx actuate ${c}`;
      expect(usage, c).toMatch(new RegExp(`^Usage: ${prefix}`));
      for (const example of examples) expect(example.replace(/^  (?:[A-Z_]+=\S+ )?/, ""), `${c}: ${example}`).toMatch(new RegExp(`^${prefix}( |$)`));
    }
    const help = (await runCli(["--help"])).out;
    expect(help).toContain("Usage: npx actuate <command> [options]");
    expect(help).toContain("A typical loop: npx actuate check && npx actuate test");
  });

  it("exits 2 with a suggestion for an unknown command or option", async () => {
    expect(await runCli(["deplyo"])).toMatchObject({ code: 2, err: expect.stringContaining("Did you mean `npx actuate deploy`?") });
    expect(await runCli(["logs", "--bogus"])).toMatchObject({ code: 2, err: expect.stringContaining("Unknown option '--bogus'") });
    expect(await runCli(["run", "not json", "--local"])).toMatchObject({ code: 2, err: expect.stringContaining("must be JSON, in single quotes") });
    expect(await runCli(["dev", "--port", "x"])).toMatchObject({ code: 2, err: expect.stringContaining("--port must be a port number") });
    expect(await runCli(["check", "--platform", "--plan", "pro"], fixture)).toMatchObject({ code: 2, err: expect.stringContaining('Unknown plan "pro"') });
  });
});

describe("actuate check", () => {
  it("lints, and with --platform runs the deploy checks for a plan", async () => {
    const lint = await runCli(["check"], fixture);
    expect(lint).toMatchObject({ code: 0, out: expect.stringContaining("✓ No replay-safety problems found") });
    // The fixture sends messages, which the Sandbox allows (through Telegram or a custom webhook).
    const sandbox = await runCli(["check", "--platform", "--plan", "sandbox", "--json"], fixture);
    expect(sandbox.code).toBe(0);
    expect(JSON.parse(sandbox.out)).toMatchObject({ errors: 0, platform: { plan: "sandbox", planSource: "--plan", issues: [] } });
    const maker = await runCli(["check", "--platform", "--plan", "maker"], fixture);
    expect(maker.code).toBe(0);
    expect(maker.out).toContain("✓ passes the platform's deploy checks");
    expect(maker.out).toContain("Deploy checks for the Maker plan (from --plan). The provider, actuator-count and deploy-budget checks need a login");
    const paid = paidProject();
    try {
      const refused = await runCli(["check", "--platform", "--plan", "sandbox", "--json"], paid);
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.out)).toMatchObject({
        errors: 1,
        platform: { plan: "sandbox", planSource: "--plan", issues: [{ rule: "plan-capability", severity: "error", message: "The Sandbox plan cannot use payment. Upgrade to Maker for payment providers." }] },
      });
      // --plan means the deploy checks, so it implies --platform.
      const implied = await runCli(["check", "--plan", "sandbox", "--json"], paid);
      expect(implied.code).toBe(1);
      expect(JSON.parse(implied.out)).toMatchObject({ ok: false, platform: { plan: "sandbox" } });
    } finally {
      rmSync(paid, { recursive: true, force: true });
    }
  });

  it("--offline skips the account even when logged in", async () => {
    const srv = await fakeServer({});
    vi.stubEnv("ACTUATE_API_TOKEN", "ak_test");
    vi.stubEnv("ACTUATE_API_URL", srv.url);
    try {
      const res = await runCli(["check", "--offline", "--plan", "maker"], fixture);
      expect(res).toMatchObject({ code: 0, out: expect.stringContaining("Offline: the provider, actuator-count and deploy-budget checks were skipped.") });
      expect(srv.requests).toEqual([]);
    } finally {
      await srv.close();
    }
  });

  it("passes a fresh project that needs a paid plan when no plan was chosen, with a warning", async () => {
    const paid = paidProject();
    try {
      const res = await runCli(["check", "--platform"], paid);
      expect(res.code).toBe(0);
      expect(res.out).toContain("warn   The Sandbox plan cannot use payment. Upgrade to Maker for payment providers. That is only the default plan here");
    } finally {
      rmSync(paid, { recursive: true, force: true });
    }
  });

  it("exits 1 on replay-safety errors and reports them as JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chk-"));
    writeFileSync(join(dir, "actuator.ts"), `import { defineActuator, z } from "@actuate/sdk";
export default defineActuator({ name: "x", description: "x", input: z.object({}), async run(ctx) { return Date.now(); } });`);
    const res = await runCli(["check", "--json"], dir);
    expect(res.code).toBe(1);
    expect(JSON.parse(res.out)).toMatchObject({ errors: 1, diagnostics: [{ rule: "no-nondeterminism-outside-step", line: 2 }] });
    expect(await runCli(["check", "nope.ts"], dir)).toMatchObject({ code: 1, err: expect.stringContaining("nope.ts not found") });
  });

  it("prints each replay-safety diagnostic once with --platform", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chk-"));
    writeFileSync(join(dir, "actuator.ts"), `import { defineActuator, z } from "@actuate/sdk";
export default defineActuator({ name: "x", description: "x", input: z.object({}), async run(ctx) { return Date.now(); } });`);
    const res = await runCli(["check", "--offline", "--plan", "maker"], dir);
    expect(res.code).toBe(1);
    expect(res.out.match(/no-nondeterminism-outside-step/g)).toHaveLength(1);
  });
});

describe("run commands against actuate dev (--local)", () => {
  const detail = {
    runId: "run_x",
    status: "WAITING",
    passes: 1,
    trigger: { kind: "api" },
    usage: { statements: 8, rowsRead: 12, rowsWritten: 9 },
    steps: [{ name: "greet", status: "COMPLETED" }, { name: "ok", status: "WAITING_APPROVAL", wakeAt: Date.UTC(2026, 0, 6) }],
    logs: [],
  };

  it("starts a run and shows where it got to, with the next command", async () => {
    const srv = await fakeServer({ "POST /run": [201, { runId: "run_x", status: "WAITING", passes: 1 }], "GET /runs/run_x": detail });
    try {
      const res = await runCli(["run", '{"name":"Aina"}', "--local", "--port", String(srv.port), "--idempotency-key", "k1"]);
      expect(res.code).toBe(0);
      expect(res.out).toContain("1 pass · 9 rows written · 12 rows read");
      expect(res.out).toContain(`npx actuate approve run_x --step ok --local --port ${srv.port}`);
      expect(res.out).toContain(`Logs: npx actuate logs run_x --local --port ${srv.port}`);
      expect(srv.requests[0]).toMatchObject({ method: "POST", path: "/run", body: { name: "Aina" }, headers: { "idempotency-key": "k1" } });
      // --json is always the run record POST /run returned, even for a waiting run (no extra GET).
      const before = srv.requests.length;
      const json = await runCli(["run", "--local", "--port", String(srv.port), "--json"]);
      expect(JSON.parse(json.out)).toEqual({ runId: "run_x", status: "WAITING", passes: 1 });
      expect(srv.requests.slice(before).map((r) => r.method)).toEqual(["POST"]);
    } finally {
      await srv.close();
    }
  });

  it("exits 1 when the run failed, and explains when actuate dev isn't running", async () => {
    const srv = await fakeServer({ "POST /run": [201, { runId: "run_f", status: "FAILED", passes: 1, error: { name: "Error", message: "boom" } }] });
    try {
      const res = await runCli(["run", "--local", "--port", String(srv.port)]);
      expect(res).toMatchObject({ code: 1, out: expect.stringContaining("error  boom") });
    } finally {
      await srv.close();
    }
    const down = await runCli(["logs", "--local", "--port", String(srv.port)]);
    expect(down).toMatchObject({ code: 1, err: expect.stringContaining("Start `npx actuate dev` in another terminal first") });
  });

  it("lists runs with filters, and shows one", async () => {
    const srv = await fakeServer({ "GET /runs?limit=5&status=WAITING": [detail], "GET /runs/run_x": detail });
    try {
      const list = await runCli(["logs", "--local", "-p", String(srv.port), "--limit", "5", "--status", "waiting"]);
      expect(list.out).toMatch(/^RUN\s+STATUS\s+PASSES\s+ROWS W\/R/);
      expect(list.out).toContain("9/12");
      const one = await runCli(["logs", "run_x", "--local", "-p", String(srv.port)]);
      expect(one.out).toContain("step  WAITING_APPROVAL ok");
      expect((await runCli(["logs", "--local", "--status", "done"])).code).toBe(2);
    } finally {
      await srv.close();
    }
  });

  it("approves, rejects and answers the waiting step, posts events and cancels", async () => {
    const answered = { ...detail, steps: [{ name: "q", status: "WAITING_INPUT" }] };
    const srv = await fakeServer({
      "GET /runs/run_x": detail,
      "GET /runs/run_q": answered,
      "POST /runs/run_x/approvals/ok/approve": { ok: true, runId: "run_x", step: "ok", approved: true },
      "POST /runs/run_x/approvals/ok/reject": { ok: false, reason: "This approval has already been decided or has expired." },
      "POST /runs/run_q/inputs/q": { ok: true },
      "POST /events/payment.run_x": { resumed: ["run_x"], buffered: false },
      "POST /events/nobody": { resumed: [], buffered: true },
      "POST /runs/run_x/cancel": { cancelled: true },
    });
    const p = ["--local", "--port", String(srv.port)];
    try {
      expect(await runCli(["approve", "run_x", "--note", "fine", ...p])).toMatchObject({ code: 0, out: expect.stringContaining('✓ Approved "ok"') });
      expect(srv.requests.find((r) => r.path.endsWith("/approve"))?.body).toEqual({ note: "fine" });
      expect(await runCli(["reject", "run_x", ...p])).toMatchObject({ code: 1, err: expect.stringContaining("already been decided") });
      expect(await runCli(["answer", "run_q", "Monday", ...p])).toMatchObject({ code: 0, out: expect.stringContaining('✓ Answered "q"') });
      expect(srv.requests.find((r) => r.path.endsWith("/inputs/q"))?.body).toEqual({ text: "Monday" });
      expect(await runCli(["answer", "run_x", "x", ...p])).toMatchObject({ code: 1, err: expect.stringContaining("waits for no question") });
      expect((await runCli(["event", "payment.run_x", '{"status":"paid"}', ...p])).out).toContain("✓ payment.run_x: resumed run_x");
      expect(srv.requests.find((r) => r.path === "/events/payment.run_x")?.body).toEqual({ status: "paid" });
      expect((await runCli(["event", "nobody", ...p])).out).toContain("buffered");
      expect(await runCli(["cancel", "run_x", ...p])).toMatchObject({ code: 0, out: "✓ Cancelled run_x" });
      expect((await runCli(["approve", ...p])).code).toBe(2);
    } finally {
      await srv.close();
    }
  });
});

describe("--json on failure", () => {
  it("prints one JSON object on stdout, with what stopped the command, and exits non-zero", async () => {
    const notLoggedIn = await runCli(["deploy", "--json"], fixture);
    expect(notLoggedIn.code).toBe(1);
    expect(JSON.parse(notLoggedIn.out)).toEqual({ ok: false, error: expect.stringContaining("Not logged in") });

    const dir = mkdtempSync(join(tmpdir(), "chk-"));
    writeFileSync(join(dir, "actuator.ts"), `import { defineActuator, z } from "@actuate/sdk";
export default defineActuator({ name: "x", description: "x", input: z.object({}), async run(ctx) { return Math.random(); } });`);
    const lint = await runCli(["deploy", "--dry-run", "--json"], dir);
    expect(lint.code).toBe(1);
    expect(JSON.parse(lint.out)).toMatchObject({ ok: false, diagnostics: [{ rule: "no-nondeterminism-outside-step" }] });
    expect(JSON.parse((await runCli(["logs", "--json"], dir)).out)).toMatchObject({ ok: false, error: expect.stringContaining("Not logged in") });
  });
});

describe("hosted run commands", () => {
  it("need a login, and read the actuator name from actuator.ts", async () => {
    expect(await runCli(["logs"], fixture)).toMatchObject({ code: 1, err: expect.stringContaining("Not logged in. Run `npx actuate login`") });
    const srv = await fakeServer({ "GET /v1/actuators/fixture_greeter/runs?limit=20": [], "GET /v1/actuators/other/runs?limit=20": [404, { error: "Actuator not found" }] });
    vi.stubEnv("ACTUATE_API_TOKEN", "ak_test");
    vi.stubEnv("ACTUATE_API_URL", srv.url);
    try {
      expect(await runCli(["logs"], fixture)).toMatchObject({ code: 0, out: "No runs yet." });
      expect(srv.requests[0]?.headers.authorization).toBe("Bearer ak_test");
      expect(await runCli(["logs", "--name", "other"], fixture)).toMatchObject({ code: 1, err: expect.stringContaining("Deploy it first") });
    } finally {
      await srv.close();
    }
  });
});

describe("actuate login", () => {
  it("checks the token, refuses agent tokens, and saves the plan", async () => {
    const srv = await fakeServer({ "GET /v1/me": { email: "a@b.test", plan: "maker" }, "GET /v1/tokens": [] });
    try {
      const res = await runCli(["login", "--token", "ak_full", "--api", srv.url]);
      expect(res).toMatchObject({ code: 0, out: expect.stringContaining("✓ Logged in as a@b.test (maker plan)") });
      const saved = JSON.parse(readFileSync(join(process.env.XDG_CONFIG_HOME!, "actuate", "credentials.json"), "utf8"));
      expect(saved).toEqual({ apiUrl: srv.url, token: "ak_full", plan: "maker", email: "a@b.test" });
    } finally {
      await srv.close();
    }
    const agent = await fakeServer({ "GET /v1/me": { email: "a@b.test", plan: "maker" }, "GET /v1/tokens": [403, { error: "This token can only start and read runs" }] });
    try {
      expect(await runCli(["login", "--token", "ak_run", "--api", agent.url])).toMatchObject({ code: 1, err: expect.stringContaining("agent (run-scoped) token") });
    } finally {
      await agent.close();
    }
    const rejected = await fakeServer({ "GET /v1/me": [401, { error: "Unauthorized" }] });
    try {
      expect(await runCli(["login", "--token", "nope", "--api", rejected.url])).toMatchObject({ code: 1, err: expect.stringContaining("That token was rejected") });
    } finally {
      await rejected.close();
    }
  });
});

describe("actuate login in the browser", () => {
  const start = { deviceCode: "cli_device", userCode: "BCDF-GHJK", verificationUrl: "https://app.test/cli?code=BCDF-GHJK", expiresIn: 600, interval: 3 };
  const login = async (polls: unknown[], begin: unknown = [201, start]) => {
    let n = 0;
    const srv = await fakeServer({ "POST /cli/login": begin, "POST /cli/login/token": () => polls[Math.min(n++, polls.length - 1)] });
    const lines: string[] = [];
    const opened: string[] = [];
    try {
      const token = await browserLogin(srv.url, { out: (l) => lines.push(l), open: (u) => opened.push(u), sleep: async () => {} });
      return { token, lines: lines.join("\n"), opened, requests: srv.requests };
    } finally {
      await srv.close();
    }
  };

  it("shows the code and the page, waits through hiccups, and returns the token", async () => {
    const res = await login([{ status: "pending" }, [503, { error: "busy" }], { status: "pending" }, { status: "approved", token: "ak_new" }]);
    expect(res.token).toBe("ak_new");
    expect(res.lines).toContain("Your code: BCDF-GHJK");
    expect(res.lines).toContain(start.verificationUrl);
    expect(res.opened).toEqual([start.verificationUrl]);
    expect(res.requests[0]!.body).toEqual({ device: expect.any(String) });
    expect(res.requests.at(-1)!.body).toEqual({ deviceCode: "cli_device" });
    // The long code is what collects the token: it is never shown.
    expect(res.lines).not.toContain("cli_device");
  });

  it("stops when it is denied or expires", async () => {
    await expect(login([{ status: "denied" }])).rejects.toThrow("denied in the dashboard");
    await expect(login([{ status: "expired" }])).rejects.toThrow("expired");
    await expect(login([{ status: "pending" }])).rejects.toThrow("expired");
  });

  it("returns null for an API without it, and never opens anything but a web page", async () => {
    expect((await login([], [404, { error: "Not found" }])).token).toBeNull();
    await expect(login([], [201, { ...start, verificationUrl: "file:///etc/passwd" }])).rejects.toThrow("isn't a web page");
  });

  it("opens a browser only where the person would see it", () => {
    expect(canOpenBrowser({}, "darwin", true)).toBe(true);
    expect(canOpenBrowser({ DISPLAY: ":0" }, "linux", true)).toBe(true);
    expect(canOpenBrowser({}, "linux", true)).toBe(false);
    expect(canOpenBrowser({ SSH_CONNECTION: "1" }, "darwin", true)).toBe(false);
    expect(canOpenBrowser({}, "darwin", false)).toBe(false);
  });

  it("takes a token piped in, and doesn't wait on a silent stdin", async () => {
    const piped = new PassThrough();
    piped.end("ak_piped\n");
    expect(await pipedToken(piped as never)).toBe("ak_piped");
    expect(await pipedToken(new PassThrough() as never, 20)).toBe("");
  });
});

describe("hints for a run waiting on a payment", () => {
  it("suggests the paid event, and points at logs with npx actuate once it is posted", async () => {
    const waiting = { runId: "run_p", status: "WAITING", passes: 1, steps: [{ name: "wait-for-deposit", status: "WAITING_EVENT", event: "payment.run_p" }], logs: [] };
    const srv = await fakeServer({ "POST /run": [201, { runId: "run_p", status: "WAITING", passes: 1 }], "GET /runs/run_p": waiting, "POST /events/payment.run_p": { resumed: ["run_p"], buffered: false } });
    try {
      const port = ["--local", "--port", String(srv.port)];
      const run = await runCli(["run", "{}", ...port]);
      expect(run.out).toContain(`Next\n  npx actuate event payment.run_p '{"status":"paid"}' --local --port ${srv.port}`);
      const event = await runCli(["event", "payment.run_p", '{"status":"paid"}', ...port]);
      expect(event.out).toContain(`See where it got to: npx actuate logs run_p --local --port ${srv.port}`);
      expect(srv.requests.at(-1)).toMatchObject({ path: "/events/payment.run_p", body: { status: "paid" } });
      expect((await runCli(["event", "--help"])).out).toContain("an empty payload is not a payment");
    } finally {
      await srv.close();
    }
  });
});

describe("actuate doctor", () => {
  it("reports each check, offline, as JSON", async () => {
    const res = await runCli(["doctor", "--offline", "--plan", "maker", "--json"], fixture);
    const results = JSON.parse(res.out) as Array<{ check: string; status: string; message: string }>;
    const by = Object.fromEntries(results.map((r) => [r.check, r]));
    expect(by.node?.status).toBe("ok");
    expect(by.load).toMatchObject({ status: "ok", message: 'actuator.ts loads: actuator "fixture_greeter"' });
    expect(by["deploy-checks"]?.status).toBe("ok");
    expect(by["provider:messaging"]).toMatchObject({ status: "info" });
    expect(by.login).toMatchObject({ status: "info", fix: "npx actuate login" });
    // Every fix that is a command is one that runs in a new project.
    for (const r of results as Array<{ fix?: string }>) if (r.fix) expect(r.fix).not.toMatch(/(^|`)actuate /);
    expect(by.tests).toMatchObject({ status: "warn" });
    // The fixture has no package.json, so the SDK isn't "installed" there: a failure, exit 1.
    expect(res.code).toBe(results.some((r) => r.status === "fail") ? 1 : 0);
  });
});

describe("actuate providers", () => {
  it("lists providers and their variables as JSON", async () => {
    const res = await runCli(["providers", "--json"]);
    const list = JSON.parse(res.out) as Array<{ kind: string; env: Array<{ name: string }> }>;
    expect(list.find((p) => p.kind === "telegram")?.env.map((e) => e.name)).toContain("TELEGRAM_BOT_TOKEN");
  });
});
