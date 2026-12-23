import { copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

export interface Recorded {
  method: string;
  path: string;
  body: unknown;
  headers: IncomingMessage["headers"];
}

/** A local HTTP server answering from `routes` ("METHOD /path" → JSON body, or [status, body]). Records every request. */
export async function fakeServer(routes: Record<string, unknown | [number, unknown] | ((body: unknown) => unknown)>) {
  const requests: Recorded[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const path = req.url ?? "/";
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method ?? "GET", path, body, headers: req.headers });
    let route = routes[`${req.method} ${path}`];
    if (typeof route === "function") route = (route as (b: unknown) => unknown)(body);
    const [status, payload] = route === undefined ? [404, { error: "not found" }] : Array.isArray(route) && typeof route[0] === "number" ? route : [200, route];
    res.writeHead(status as number, { "content-type": "application/json" }).end(JSON.stringify(payload));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { port, url: `http://127.0.0.1:${port}`, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Run the CLI in-process and capture what it prints. */
export async function runCli(args: string[], cwd?: string) {
  const { main } = await import("../src/cli.js");
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { out: (l) => out.push(l), err: (l) => err.push(l), ...(cwd ? { cwd } : {}) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const secretFixture = fileURLToPath(new URL("./fixtures/secret-project", import.meta.url));

/**
 * A copy of the secret-project fixture with this actuate.config.json. By default next to the fixture, inside this
 * repository's git work tree (so @actuate/sdk resolves); `outsideRepo` puts it in the OS temp folder, with
 * @actuate/sdk linked in. Remove it after.
 */
export function secretProject(config: unknown, opts: { outsideRepo?: boolean } = {}): string {
  const dir = opts.outsideRepo ? mkdtempSync(join(tmpdir(), "actuate-secret-")) : mkdtempSync(join(fileURLToPath(new URL("./fixtures", import.meta.url)), ".tmp-"));
  copyFileSync(join(secretFixture, "actuator.ts"), join(dir, "actuator.ts"));
  writeFileSync(join(dir, "actuate.config.json"), JSON.stringify(config));
  if (opts.outsideRepo) {
    mkdirSync(join(dir, "node_modules", "@actuate"), { recursive: true });
    symlinkSync(fileURLToPath(new URL("../../sdk", import.meta.url)), join(dir, "node_modules", "@actuate", "sdk"), "dir");
  }
  return dir;
}

/**
 * A project like fixtures/project whose actuator also takes payments, which no plan without payment providers (the
 * Sandbox) deploys. Under fixtures/, so @actuate/sdk resolves; remove it with rmSync when done.
 */
export function paidProject(): string {
  const dir = mkdtempSync(join(fileURLToPath(new URL("./fixtures", import.meta.url)), ".tmp-"));
  writeFileSync(
    join(dir, "actuator.ts"),
    `import { defineActuator, z } from "@actuate/sdk";
export default defineActuator({
  name: "fixture_biller",
  description: "Bills someone. A fixture for the CLI's tests.",
  input: z.object({ name: z.string().min(1) }),
  capabilities: ["payment", "messaging"],
  async run(ctx, input) {
    return ctx.step.do("bill", () => ctx.payment.createBill({ amount: 10, currency: "MYR", referenceId: input.name }));
  },
});
`,
  );
  return dir;
}
