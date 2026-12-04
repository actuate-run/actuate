/**
 * Self-host path: the public runtime on plain workerd (via Miniflare), with
 * a real SQLite-backed Durable Object and real alarms. No Cloudflare account.
 */
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let mf: Miniflare;
let script: string;
const base = "http://actuate.test";

async function call(path: string, init?: RequestInit & { json?: unknown }) {
  const res = await mf.dispatchFetch(`${base}${path}`, {
    ...init,
    ...(init?.json !== undefined ? { method: init.method ?? "POST", body: JSON.stringify(init.json), headers: { "content-type": "application/json", ...(init.headers as object) } } : {}),
  } as never);
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* html or csv */
  }
  return { status: res.status, body };
}

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() - start > ms) return v;
    await new Promise((r) => setTimeout(r, 200));
  }
}

beforeAll(async () => {
  const out = await build({
    entryPoints: [fileURLToPath(new URL("./fixtures/entry.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    external: ["cloudflare:workers"],
    conditions: ["workerd", "worker", "import"],
    mainFields: ["module", "main"],
    write: false,
  });
  script = out.outputFiles[0]!.text;
  mf = new Miniflare({
    modules: true,
    script,
    compatibilityDate: "2025-09-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { ACTUATOR: { className: "ActuatorObject", useSQLite: true } },
    bindings: { ACTUATE_CONFIG: JSON.stringify({ greeting: "Hello", apiKey: "sk_e2e_secret_value" }), ACTUATE_TOKEN: "admin", ACTUATE_RUN_TOKEN: "agent", ACTUATE_WEBHOOK_SECRET: "whs_test" },
  });
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
});

const auth = { authorization: "Bearer admin" };
const agentAuth = { authorization: "Bearer agent" };

describe("self-hosted runtime on workerd", () => {
  // Runs first: a stranger's Host header must not choose where approval links point.
  it("learns its public origin only from an owner request", async () => {
    for (const init of [{}, { headers: agentAuth }]) (await mf.dispatchFetch("http://attacker.example/health", init as never)).body?.cancel();
    const viaAgent = await mf.dispatchFetch("http://attacker.example/run", {
      method: "POST",
      body: JSON.stringify({ name: "Eve", mode: "approval" }),
      headers: { ...agentAuth, "content-type": "application/json" },
    });
    const runId = (await viaAgent.json<any>()).runId;
    const links = await call(`/runs/${runId}/approvals/ok/links`, { headers: auth });
    expect(new URL(links.body.approveUrl).origin).toBe(base);
    await call(`/runs/${runId}/cancel`, { headers: auth, method: "POST" });
  });

  it("describes the actuator and enforces the admin token", async () => {
    expect((await call("/")).status).toBe(401);
    const info = await call("/", { headers: auth });
    expect(info.body).toMatchObject({ name: "e2e_booking", capabilities: ["messaging"], configError: null });
    expect(info.body.input.required).toEqual(["name", "mode"]);
  });

  it("gives an agent's run token no way past its own approval", async () => {
    const started = await call("/run", { headers: agentAuth, json: { name: "Agent", mode: "approval" } });
    expect(started.status).toBe(201);
    const runId = started.body.runId;
    expect((await call("/", { headers: agentAuth })).status).toBe(200);
    expect((await call(`/runs/${runId}`, { headers: agentAuth })).body.status).toBe("WAITING");
    const refused = [
      call(`/runs/${runId}/approvals/ok/approve`, { headers: agentAuth, json: { by: "manager" } }),
      call(`/runs/${runId}/approvals/ok/links`, { headers: agentAuth }),
      call(`/runs/${runId}/inputs/ok`, { headers: agentAuth, json: { text: "yes" } }),
      call(`/runs/${runId}/cancel`, { headers: agentAuth, method: "POST" }),
      call(`/events/payment.${runId}`, { headers: agentAuth, json: { status: "paid" } }),
      call("/approvals", { headers: agentAuth }),
      call("/runs", { headers: agentAuth }),
      call("/tables", { headers: agentAuth }),
    ];
    for (const res of await Promise.all(refused)) expect(res.status).toBe(403);
    expect((await call(`/runs/${runId}`, { headers: auth })).body.status).toBe("WAITING");
    expect((await call("/run", { headers: { authorization: "Bearer nope" }, json: { name: "X", mode: "sleep" } })).status).toBe(401);
    await call(`/runs/${runId}/cancel`, { headers: auth, method: "POST" });
  });

  it("only accepts events by POST outside actuate dev", async () => {
    expect((await call("/events/payment.anything", { headers: auth })).status).toBe(404);
  });

  it("validates input before running", async () => {
    const res = await call("/run", { headers: auth, json: { name: 42 } });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("Invalid input");
  });

  it("waits for an event, resumes, and writes to SQLite", async () => {
    const started = await call("/run", { headers: { ...auth, "idempotency-key": "k1" }, json: { name: "Aina", mode: "payment" } });
    expect(started.status).toBe(201);
    expect(started.body.status).toBe("WAITING");
    const runId = started.body.runId;

    const again = await call("/run", { headers: { ...auth, "idempotency-key": "k1" }, json: { name: "Aina", mode: "payment" } });
    expect(again.status).toBe(200);
    expect(again.body.runId).toBe(runId);

    const ev = await call(`/events/payment.${runId}`, { headers: auth, json: { amount: 50 } });
    expect(ev.body.resumed).toEqual([runId]);

    const run = await call(`/runs/${runId}`, { headers: auth });
    expect(run.body).toMatchObject({ status: "COMPLETED", output: { status: "PAID" } });
    expect(run.body.steps.map((s: any) => s.name)).toEqual(["save", "greet", "payment", "mark"]);

    const page = await call(`/runs?before=${encodeURIComponent(runId)}`, { headers: auth });
    expect(page.body.every((r: any) => r.runId < runId)).toBe(true);

    const csv = await call("/tables/bookings?format=csv", { headers: auth });
    expect(csv.body).toContain(`${runId},Aina,PAID`);
  });

  it("wakes a sleeping run from a real Durable Object alarm", async () => {
    const started = await call("/run", { headers: auth, json: { name: "Wei", mode: "sleep" } });
    expect(started.body.status).toBe("WAITING");
    const run = await waitFor(
      () => call(`/runs/${started.body.runId}`, { headers: auth }),
      (r) => r.body.status === "COMPLETED",
    );
    expect(run.body.output).toEqual({ status: "WOKE" });
  });

  it("approval links show a page on GET and only decide on POST", async () => {
    const started = await call("/run", { headers: auth, json: { name: "Raj", mode: "approval" } });
    const runId = started.body.runId;
    const run = await call(`/runs/${runId}`, { headers: auth });
    expect(JSON.stringify(run.body.logs)).not.toContain("token="); // links never appear in run logs
    expect((await call(`/runs/${runId}/approvals/ok/links`)).status).toBe(401); // owner only
    const approveUrl: string = (await call(`/runs/${runId}/approvals/ok/links`, { headers: auth })).body.approveUrl;
    const token = new URL(approveUrl).searchParams.get("token")!;
    expect(new URL(approveUrl).origin).toBe(base);

    const page = await call(`/approve?token=${token}`);
    expect(page.body).toContain('<form method="post">');
    const headers = (await mf.dispatchFetch(`${base}/approve?token=${token}`)).headers;
    expect(headers.get("cache-control")).toBe("no-store");
    expect(headers.get("x-frame-options")).toBe("DENY");
    expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect((await call(`/runs/${runId}`, { headers: auth })).body.status).toBe("WAITING");

    const res = await mf.dispatchFetch(`${base}/approve`, {
      method: "POST",
      body: new URLSearchParams({ token }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Approved");
    expect((await call(`/runs/${runId}`, { headers: auth })).body.output).toEqual({ status: "APPROVED" });

    const second = await mf.dispatchFetch(`${base}/approve`, {
      method: "POST",
      body: new URLSearchParams({ token }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    expect(second.status).toBe(410);
  });

  it("shows the approver the run's input on the link's page, secrets redacted, cut when long, and not with showInput: false", async () => {
    const pageFor = async (input: { name: string; mode: string }, step = "ok") => {
      const started = await call("/run", { headers: auth, json: input });
      const links = (await call(`/runs/${started.body.runId}/approvals/${step}/links`, { headers: auth })).body;
      const page = await call(`/approve?token=${new URL(links.approveUrl ?? links.answerUrl).searchParams.get("token")}`);
      return { runId: started.body.runId as string, page: page.body as string };
    };
    // The secret config value in the input is redacted; the rest is pretty-printed and HTML-escaped.
    const secret = await pageFor({ name: "sk_e2e_secret_value <b>", mode: "approval" });
    expect(secret.page).toContain('<pre class="input">{\n  &quot;name&quot;: &quot;[secret] &lt;b&gt;&quot;,\n  &quot;mode&quot;: &quot;approval&quot;\n}</pre>');
    expect(secret.page).not.toContain("sk_e2e_secret_value");
    expect(secret.page).toContain("Approve?");
    // The approvals queue (owner only) carries the same view; the agent's run read gains nothing.
    const queued = (await call("/approvals", { headers: auth })).body.find((a: any) => a.runId === secret.runId);
    expect(queued.input).toEqual({ text: '{\n  "name": "[secret] <b>",\n  "mode": "approval"\n}', shortened: false });
    const asAgent = (await call(`/runs/${secret.runId}`, { headers: agentAuth })).body;
    expect(asAgent.steps.find((s: any) => s.name === "ok").output).toEqual({ message: "Approve?" });
    expect(JSON.stringify(asAgent)).not.toMatch(/shortened|sk_e2e_secret_value/);
    // A question's page too.
    const asked = await pageFor({ name: "Asked", mode: "ask" }, "why");
    expect(asked.page).toContain("&quot;name&quot;: &quot;Asked&quot;");
    // Long and padded: the long value is shortened on its own, and the key after it still shows.
    const long = await pageFor({ name: "y".repeat(6_000), mode: "approval" });
    expect(long.page).toMatch(/&quot;name&quot;: &quot;y+…&quot;\(\+5,\d{3} characters\),\n  &quot;mode&quot;: &quot;approval&quot;/);
    expect(long.page).toContain("Some values are shortened here. The whole input is on the run's page.");
    expect(long.page).not.toContain("y".repeat(1_000));
    // Invisible and bidi characters are escaped on the page.
    const sneaky = await pageFor({ name: "a\u202eb\u2028c\u200bd", mode: "approval" });
    expect(sneaky.page).toContain("&quot;a\\u202eb\\u2028c\\u200bd&quot;");
    expect(sneaky.page).not.toMatch(/[\u202e\u2028\u200b]/u);
    // showInput: false: the message alone, as before.
    const hidden = await pageFor({ name: "Hidden Person", mode: "private" });
    expect(hidden.page).toContain("Approve the private one?");
    expect(hidden.page).not.toContain("Hidden Person");
    expect(hidden.page).not.toContain('class="input"');
    for (const runId of [secret.runId, asked.runId, long.runId, sneaky.runId, hidden.runId]) await call(`/runs/${runId}/cancel`, { headers: auth, method: "POST" });
  });

  it("answers a waitForInput step through the owner route", async () => {
    const started = await call("/run", { headers: auth, json: { name: "Mei", mode: "ask" } });
    expect((await call(`/runs/${started.body.runId}/inputs/why`, { json: { text: "x" } })).status).toBe(401);
    expect((await call(`/runs/${started.body.runId}/inputs/why`, { headers: auth, json: { text: "Because" } })).body.ok).toBe(true);
    expect((await call(`/runs/${started.body.runId}`, { headers: auth })).body.output).toEqual({ status: "Because" });
  });

  it("fails a run that throws ToolError with its code, retryable flag and details, without retrying the step", async () => {
    const failed = await call("/run", { headers: agentAuth, json: { name: "Mei", mode: "refuse" } });
    expect(failed.status).toBe(201);
    expect(failed.body).toMatchObject({
      status: "FAILED",
      error: { name: "ToolError", code: "FULLY_BOOKED", retryable: false, message: "No slot left for Mei.", details: { next: "2026-12-01", key: "[secret]" } },
    });
    // The agent's token reads the same error later; the owner sees the step failed on its first attempt.
    expect((await call(`/runs/${failed.body.runId}`, { headers: agentAuth })).body.error).toMatchObject({ code: "FULLY_BOOKED", retryable: false });
    const read = await call(`/runs/${failed.body.runId}`, { headers: auth });
    expect(read.body.steps.find((s: { name: string }) => s.name === "check")).toMatchObject({ status: "FAILED", attempts: 1 });
    expect(JSON.stringify(read.body)).not.toContain("sk_e2e_secret_value");

    const later = await call("/run", { headers: agentAuth, json: { name: "later", mode: "refuse" } });
    expect(later.body.error).toMatchObject({ code: "FULLY_BOOKED", retryable: true });
  });

  it("keeps secret config values out of every run read, while the run itself sees the real value", async () => {
    const secret = "sk_e2e_secret_value";
    const done = await call("/run", { headers: auth, json: { name: "Sam", mode: "leak" } });
    expect(done.body).toMatchObject({ status: "COMPLETED", output: { key: "[secret]", same: true } });
    const failed = await call("/run", { headers: agentAuth, json: { name: "fail", mode: "leak" } });
    expect(failed.body).toMatchObject({ status: "FAILED", error: { message: "refused [secret]" } });

    const reads = await Promise.all([
      call(`/runs/${done.body.runId}`, { headers: auth }),
      call(`/runs/${done.body.runId}`, { headers: agentAuth }),
      call(`/runs/${failed.body.runId}`, { headers: auth }),
      call("/runs", { headers: auth }),
    ]);
    const run = reads[0]!.body;
    expect(run.steps.find((s: { name: string }) => s.name === "read-key").output).toBe("[secret]");
    expect(run.logs.map((l: { message: string }) => l.message)).toContain("key is [secret]");
    for (const read of [done, failed, ...reads]) expect(JSON.stringify(read.body)).not.toContain(secret);
    // The config's JSON Schema marks the field, so other tools can tell it is secret.
    expect((await call("/", { headers: auth })).body.config.properties.apiKey).toMatchObject({ writeOnly: true });
  });

  it("hands ctx.notifyOwner messages to the notifier createRuntime was given, secrets redacted", async () => {
    const res = await call("/run", { headers: auth, json: { name: "Ana", mode: "notify" } });
    expect(res.body).toMatchObject({ status: "COMPLETED", output: { sent: false, reason: "Heads up / redacted / keyed" } });
    const run = await call(`/runs/${res.body.runId}`, { headers: auth });
    expect(run.body.logs).toMatchObject([{ level: "warn", message: "Owner notification not sent: Heads up / redacted / keyed" }]);
  });

  it("accepts webhooks by secret or signature, and dedupes signed replays by signature", async () => {
    const body = JSON.stringify({ name: "Hook", mode: "sleep" });
    const post = (headers: Record<string, string>, b = body) =>
      mf.dispatchFetch(`${base}/webhook`, { method: "POST", body: b, headers: { "content-type": "application/json", ...headers } });
    expect((await post({})).status).toBe(401);
    expect((await post({ "x-actuate-secret": "nope" })).status).toBe(401);
    expect((await post({ "x-actuate-secret": "whs_test" })).status).toBe(201);

    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("whs_test"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))).toString("hex");
    expect((await post({ "x-hub-signature-256": `sha256=${"0".repeat(64)}` })).status).toBe(401);
    const first = await post({ "x-hub-signature-256": `sha256=${mac}`, "x-github-delivery": "d1" });
    expect(first.status).toBe(201);
    const runId = ((await first.json()) as { runId: string }).runId;
    // Same signed body, new (unsigned) delivery ID and idempotency key: the same run, not a new one.
    const replay = await post({ "x-hub-signature-256": `sha256=${mac}`, "x-github-delivery": "d2", "idempotency-key": "other" });
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { runId: string }).runId).toBe(runId);
    expect((await post({ "x-hub-signature-256": `sha256=${mac}` }, body + " ")).status).toBe(401);
  });
});

describe("a malformed ACTUATE_CONFIG", () => {
  it("is reported by position, never by quoting the text around the error", async () => {
    const bad = new Miniflare({
      modules: true,
      script,
      compatibilityDate: "2025-09-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { ACTUATOR: { className: "ActuatorObject", useSQLite: true } },
      bindings: { ACTUATE_CONFIG: '{"apiKey": sk_live_PARTIAL_SECRET}', ACTUATE_TOKEN: "admin", ACTUATE_RUN_TOKEN: "agent" },
    });
    try {
      const get = async (path: string, init: RequestInit = {}) => (await bad.dispatchFetch(`${base}${path}`, init as never)).json<any>();
      const info = await get("/", { headers: agentAuth });
      expect(info.configError).toMatch(/^Invalid ACTUATE_CONFIG: it is not valid JSON( \(line 1, column \d+\))?\.$/);
      const run = await get("/run", { method: "POST", body: JSON.stringify({ name: "A", mode: "sleep" }), headers: { ...agentAuth, "content-type": "application/json" } });
      expect(run).toMatchObject({ status: "FAILED", error: { message: info.configError } });
      expect(JSON.stringify([info, run, await get("/runs", { headers: auth })])).not.toContain("sk_live");
    } finally {
      await bad.dispose();
    }
  });
});

describe("a config that throws while loading", () => {
  async function serve(className: string) {
    const out = await build({
      entryPoints: [fileURLToPath(new URL("./fixtures/config-errors-entry.ts", import.meta.url))],
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      external: ["cloudflare:workers"],
      conditions: ["workerd", "worker", "import"],
      mainFields: ["module", "main"],
      write: false,
    });
    return new Miniflare({
      modules: true,
      script: out.outputFiles[0]!.text,
      compatibilityDate: "2025-09-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { ACTUATOR: { className, useSQLite: true } },
      bindings: { ACTUATE_CONFIG: JSON.stringify({ apiKey: "sk_live_RAW_CONFIG_SECRET" }), ACTUATE_TOKEN: "admin", ACTUATE_RUN_TOKEN: "agent" },
    });
  }
  const reads = async (mf: Miniflare, describe = true) => {
    const get = async (path: string, init: RequestInit = {}) => (await mf.dispatchFetch(`${base}${path}`, init as never)).json<any>();
    const run = await get("/run", { method: "POST", body: "{}", headers: { ...agentAuth, "content-type": "application/json" } });
    return { run, info: describe ? await get("/", { headers: agentAuth }) : null };
  };

  it("redacts a schema transform's error with the secrets of the raw config", async () => {
    const mf = await serve("TransformObject");
    try {
      const { run, info } = await reads(mf);
      expect(info.configError).toBe("Invalid configuration: cannot use [secret]");
      expect(run).toMatchObject({ status: "FAILED", error: { message: "Invalid configuration: cannot use [secret]" } });
    } finally {
      await mf.dispose();
    }
  });

  it("does not echo what a custom config(env) threw", async () => {
    const mf = await serve("CustomConfigObject");
    try {
      const { run, info } = await reads(mf);
      expect(info.configError).toBe("Invalid configuration: config(env) threw TypeError. The error is in the worker's logs.");
      expect(run.error.message).toBe(info.configError);
      expect(JSON.stringify([run, info])).not.toContain("sk_live");
    } finally {
      await mf.dispose();
    }
  });

  it("does not echo what an unreadable schema threw", async () => {
    const mf = await serve("UnreadableObject");
    try {
      // GET / can't describe this schema either; the run says why the config failed.
      const { run } = await reads(mf, false);
      expect(run).toMatchObject({ status: "FAILED", error: { message: "Invalid configuration: the config schema threw RangeError. The error is in the worker's logs." } });
      expect(JSON.stringify(run)).not.toContain("sk_live");
    } finally {
      await mf.dispose();
    }
  });
});
