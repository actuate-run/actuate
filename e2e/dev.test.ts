/**
 * `actuate dev`'s runtime (the CLI's dev entry) on workerd via Miniflare: the platform's guards,
 * and rows metered with Cloudflare's own counters and reported per run.
 */
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { devEntry } from "../packages/cli/src/dev.js";
import { workerBuildOptions } from "../packages/cli/src/load.js";

const actuator = fileURLToPath(new URL("./fixtures/guarded.ts", import.meta.url));

async function start(plan: "sandbox" | "maker" | null, opts: { refuseCapabilities?: boolean; bindings?: Record<string, string> } = {}) {
  /** What the worker printed: the terminal of `actuate dev`. */
  const output = { text: "" };
  const out = await build({ ...workerBuildOptions, stdin: { contents: devEntry(actuator, 8787, plan, { ...(opts.refuseCapabilities !== undefined ? { refuseCapabilities: opts.refuseCapabilities } : {}) }), resolveDir: process.cwd(), loader: "ts" }, write: false });
  const mf = new Miniflare({
    modules: true,
    script: out.outputFiles[0]!.text,
    compatibilityDate: "2025-09-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { ACTUATOR: { className: "ActuatorObject", useSQLite: true } },
    bindings: { ACTUATE_DEV: "1", ACTUATE_CONFIG: JSON.stringify({ apiKey: "sk_dev_secret_value" }), ...opts.bindings },
    handleRuntimeStdio: (stdout) => stdout.on("data", (chunk: Buffer) => void (output.text += chunk.toString())),
  });
  const call = async (path: string, body?: unknown) => {
    const res = await mf.dispatchFetch(`http://localhost${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    return res.json<any>();
  };
  return { mf, call, output };
}

describe("actuate dev with the platform's guards (Sandbox)", () => {
  let dev: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    dev = await start("sandbox");
  }, 60_000);
  afterAll(() => dev?.mf.dispose());

  it("reports rows read and written per run, with Cloudflare's counters, and doesn't count reads made to show them", async () => {
    const run = await dev.call("/run", { mode: "ok" });
    expect(run).toMatchObject({ status: "COMPLETED", usage: { rowsWritten: expect.any(Number), rowsRead: expect.any(Number) } });
    expect(run.usage.rowsWritten).toBeGreaterThanOrEqual(4);
    const first = await dev.call(`/runs/${run.runId}`);
    const again = await dev.call(`/runs/${run.runId}`);
    expect(first.usage).toEqual(run.usage);
    expect(again.usage).toEqual(run.usage);
    const list = await dev.call("/runs");
    expect(list.find((r: { runId: string }) => r.runId === run.runId).usage).toEqual(run.usage);
  });

  it("serves the actuator over MCP with no token, to this machine only, and doesn't count reads as the run's cost", async () => {
    const rpc = (method: string, params: object) => dev.call("/mcp", { jsonrpc: "2.0", id: 1, method, params });
    expect((await rpc("tools/list", {})).result.tools.map((t: { name: string }) => t.name)).toEqual([expect.any(String), "actuate_get_run"]);
    const { tools } = (await rpc("tools/list", {})).result;
    await rpc("tools/call", { name: tools[0].name, arguments: { mode: "ok" } });
    const [run] = await dev.call("/runs");
    expect(run).toMatchObject({ status: "COMPLETED", trigger: { kind: "mcp" }, usage: { rowsWritten: expect.any(Number) } });
    expect(run.usage.rowsWritten).toBeGreaterThanOrEqual(4);
    await rpc("tools/call", { name: "actuate_get_run", arguments: { runId: run.runId } });
    expect((await dev.call(`/runs/${run.runId}`)).usage).toEqual(run.usage);

    // A web page can't use it: neither another site's nor one that points its own name at this machine.
    const list = { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) };
    expect((await dev.mf.dispatchFetch("http://localhost/mcp", { ...list, headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await dev.mf.dispatchFetch("http://evil.example/mcp", list)).status).toBe(403);
  });

  it("refuses the SQL the platform refuses", async () => {
    const run = await dev.call("/run", { mode: "pragma" });
    expect(run).toMatchObject({ status: "FAILED", error: { message: "PRAGMA, ATTACH, DETACH, VACUUM and REINDEX are not allowed." } });
  });

  it("fails step results over 1 MiB", async () => {
    const run = await dev.call("/run", { mode: "big" });
    expect(run).toMatchObject({ status: "FAILED", error: { message: "A step's result may be at most 1024 KiB of JSON." } });
  });

  it("refuses capabilities the plan doesn't include, as the platform refuses the deploy", async () => {
    const run = await dev.call("/run", { mode: "bill" });
    expect(run).toMatchObject({ status: "FAILED", error: { message: "The Sandbox plan cannot use payment. Upgrade to Maker for payment providers." } });
  });

  it("sends messages, which the Sandbox allows", async () => {
    expect(await dev.call("/run", { mode: "send" })).toMatchObject({ status: "COMPLETED", output: "console" });
  });

  it("applies the plan's longest wait", async () => {
    const run = await dev.call("/run", { mode: "sleep" });
    expect(run).toMatchObject({ status: "FAILED", error: { message: 'Step "long" sleeps 2592000s, longer than this plan allows (604800s).' } });
  });
});

describe("actuate dev on the Sandbox with a messaging provider the plan doesn't allow", () => {
  it("refuses sends through it with the platform's wording, before anything is sent", async () => {
    const dev = await start("sandbox", { bindings: { ACTUATE_MESSAGING: "slack", SLACK_WEBHOOK_URL: "https://hooks.slack.com/services/T0/B0/X" } });
    try {
      expect(await dev.call("/run", { mode: "send" })).toMatchObject({
        status: "FAILED",
        error: { message: "The Sandbox plan sends messages through Telegram or a custom webhook only, not Slack. Upgrade to Maker to send through Slack." },
      });
    } finally {
      await dev.mf.dispose();
    }
  }, 60_000);
});

describe("actuate dev on a Sandbox plan that was only defaulted", () => {
  it("keeps the guards but lets capabilities through (the startup warning says the deploy would be refused)", async () => {
    const dev = await start("sandbox", { refuseCapabilities: false });
    try {
      expect(await dev.call("/run", { mode: "bill" })).toMatchObject({ status: "COMPLETED" });
      expect(await dev.call("/run", { mode: "pragma" })).toMatchObject({ status: "FAILED" });
    } finally {
      await dev.mf.dispose();
    }
  }, 60_000);
});

describe("actuate dev --no-guards", () => {
  let dev: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    dev = await start(null);
  }, 60_000);
  afterAll(() => dev?.mf.dispose());

  it("redacts secret config values from what it shows, as the platform does", async () => {
    const run = await dev.call("/run", { mode: "leak" });
    expect(run).toMatchObject({ status: "COMPLETED", output: "[secret]" });
    const read = await dev.call(`/runs/${run.runId}`);
    expect(read.logs.map((l: { message: string }) => l.message)).toContain("key [secret]");
    expect(JSON.stringify([run, read, await dev.call("/runs")])).not.toContain("sk_dev_secret_value");
  });

  it("prints ctx.notifyOwner messages in the terminal, secrets redacted, and reports them sent", async () => {
    const run = await dev.call("/run", { mode: "notify" });
    expect(run).toMatchObject({ status: "COMPLETED", output: { sent: true } });
    for (let i = 0; i < 50 && !dev.output.text.includes(run.runId); i++) await new Promise((r) => setTimeout(r, 50));
    expect(dev.output.text).toContain(`📣  [owner notification: From dev]\nRun ${run.runId} with [secret]\n`);
    expect(dev.output.text).not.toContain("sk_dev_secret_value");
  });

  it('prints notify: "owner" approval links in the terminal, secrets redacted, and keeps them out of the run', async () => {
    const run = await dev.call("/run", { mode: "ask-owner" });
    expect(run).toMatchObject({ status: "WAITING" });
    for (let i = 0; i < 50 && !dev.output.text.includes("Ship it?"); i++) await new Promise((r) => setTimeout(r, 50));
    // The default showInput ("page"): one line points to the link, whose page shows the input.
    expect(dev.output.text).toMatch(
      /📣 {2}\[owner notification: Approval needed: e2e_guarded\]\nShip it\? \(\[secret\]\)\n\nApprove: http:\/\/localhost\/approve\?token=\S+\nReject: http:\/\/localhost\/approve\?token=\S+\n\nOpen the link to see the input the tool was called with\.\n/,
    );
    expect(dev.output.text).not.toContain("sk_dev_secret_value");
    // The link's page, from the runtime under actuate dev, shows the input too.
    const approve = /Approve: (http:\/\/localhost\/approve\?token=\S+)\n/.exec(dev.output.text)![1]!;
    const page = await (await dev.mf.dispatchFetch(approve)).text();
    expect(page).toContain(`<pre class="input">{\n  &quot;mode&quot;: &quot;ask-owner&quot;\n}</pre>`);
    const read = await dev.call(`/runs/${run.runId}`);
    expect(read.logs.map((l: { level: string }) => l.level)).toEqual(["info"]); // sent: no warning
    expect(JSON.stringify(read)).not.toContain("token=");
  });

  it('prints the input after the links with showInput: "notify", invisible and bidi characters escaped', async () => {
    const run = await dev.call("/run", { mode: "show-owner", note: "a\u202eb\u2028c\u200bd" });
    expect(run).toMatchObject({ status: "WAITING" });
    for (let i = 0; i < 50 && !dev.output.text.includes("Ship this?"); i++) await new Promise((r) => setTimeout(r, 50));
    const printed = dev.output.text.slice(dev.output.text.indexOf("Ship this?"));
    expect(printed).toMatch(/^Ship this\?\n\nApprove: \S+\nReject: \S+\n\nInput:\n\{\n {2}"mode": "show-owner",\n {2}"note": "a\\u202eb\\u2028c\\u200bd"\n\}\n/);
    expect(printed).not.toMatch(/[\u202e\u2028\u200b]/u);
  });

  it("allows what the guards refuse, and still meters rows", async () => {
    expect(await dev.call("/run", { mode: "pragma" })).toMatchObject({ status: "COMPLETED", output: 2 });
    expect(await dev.call("/run", { mode: "big" })).toMatchObject({ status: "COMPLETED", output: 1_100_000 });
    expect(await dev.call("/run", { mode: "send" })).toMatchObject({ status: "COMPLETED", output: "console" });
    const sleeping = await dev.call("/run", { mode: "sleep" });
    expect(sleeping).toMatchObject({ status: "WAITING" });
    expect(sleeping.usage.rowsWritten).toBeGreaterThan(0);
  });
});
