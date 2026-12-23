import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KNOWN_TEMPLATES, MIN_NODE, parseCreateArgs, scaffold, templateNames } from "../src/index.js";

const quiet = () => {};

describe("scaffold", () => {
  it("writes the hello starter", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "ca-")), "my-bot");
    await scaffold({ dir, log: quiet });
    expect(readdirSync(dir).sort()).toEqual([".gitignore", "AGENTS.md", "actuate.config.json", "actuator.test.ts", "actuator.ts", "package.json", "tsconfig.json"]);
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))).toMatchObject({
      name: "my-bot",
      scripts: { dev: "actuate dev", test: "actuate test", check: "actuate check --platform" },
      devDependencies: { "@types/node": expect.any(String) },
    });
    // The example test uses only node:test and @actuate/cli/testing, so `npm install` needs nothing more.
    const test = readFileSync(join(dir, "actuator.test.ts"), "utf8");
    expect(test).toContain('from "@actuate/cli/testing"');
    expect(test).not.toContain("vitest");
    expect(readFileSync(join(dir, "AGENTS.md"), "utf8")).toContain("npx actuate deploy --dry-run");
  });

  it("fetches a named template from the templates repo", async () => {
    const urls: string[] = [];
    const fakeFetch = (async (url: string) => {
      urls.push(url);
      if (url.endsWith("/actuator.ts")) return new Response("// template");
      if (url.endsWith("/README.md")) return new Response("# readme");
      if (url.endsWith("/actuator.test.ts")) return new Response("// its test");
      return new Response("", { status: 404 });
    }) as typeof fetch;
    const dir = join(mkdtempSync(join(tmpdir(), "ca-")), "x");
    await scaffold({ dir, template: "daily-report", fetch: fakeFetch, log: quiet });
    expect(urls[0]).toBe("https://raw.githubusercontent.com/actuate-run/templates/main/daily-report/actuator.ts");
    expect(readFileSync(join(dir, "actuator.ts"), "utf8")).toBe("// template");
    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("# readme");
    expect(readFileSync(join(dir, "actuator.test.ts"), "utf8")).toBe("// its test");
  });

  it("refuses non-empty directories and bad template names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ca-"));
    await scaffold({ dir: join(dir, "a"), log: quiet });
    await expect(scaffold({ dir: join(dir, "a"), log: quiet })).rejects.toThrow(/not empty/);
    await expect(scaffold({ dir: join(dir, "b"), template: "../etc", log: quiet })).rejects.toThrow(/Invalid template/);
    for (const ref of ["../../evil/repo/main", "main/../../x", "-x", "a b"]) {
      await expect(scaffold({ dir: join(dir, "b"), template: "daily-report", ref, log: quiet })).rejects.toThrow(/Invalid git ref/);
    }
    const notFound = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    await expect(scaffold({ dir: join(dir, "c"), template: "nope", fetch: notFound, log: quiet })).rejects.toThrow(/not found in actuate-run\/templates@main \(HTTP 404\)\./);
  });

  it("names the templates when the one asked for doesn't exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ca-"));
    // GitHub answers: the names are the folders that hold an actuator.ts, whatever this release knew of.
    const urls: string[] = [];
    const listing = (async (url: string) => {
      urls.push(url);
      if (!url.startsWith("https://api.github.com/")) return new Response("", { status: 404 });
      return Response.json({ tree: [{ path: "README.md" }, { path: "scripts/env-examples.mjs" }, { path: "test/check.test.ts" }, { path: "refund-order/actuator.ts" }, { path: "refund-order/README.md" }, { path: "brand-new/actuator.ts" }, { path: "nested/deep/actuator.ts" }] });
    }) as typeof fetch;
    const error = await scaffold({ dir: join(dir, "a"), template: "nope", ref: "v1", fetch: listing, log: quiet }).catch((e: Error) => e);
    expect((error as Error).message).toBe(
      'Template "nope" not found in actuate-run/templates@v1 (HTTP 404).\nTemplates: brand-new, refund-order\nWhat each one does: https://github.com/actuate-run/templates',
    );
    expect(urls).toContain("https://api.github.com/repos/actuate-run/templates/git/trees/v1?recursive=1");
    // GitHub can't be asked (offline, rate-limited, nonsense): the names this release shipped with.
    const offline = (async (url: string) => {
      if (url.startsWith("https://api.github.com/")) throw new TypeError("fetch failed");
      return new Response("", { status: 404 });
    }) as typeof fetch;
    await expect(scaffold({ dir: join(dir, "b"), template: "nope", fetch: offline, log: quiet })).rejects.toThrow(`Templates: ${KNOWN_TEMPLATES.join(", ")}\n`);
    for (const broken of [new Response("rate limited", { status: 403 }), new Response("<html>"), Response.json({ tree: [] })]) {
      expect(await templateNames("main", (async () => broken.clone()) as unknown as typeof fetch)).toEqual([...KNOWN_TEMPLATES]);
    }
    expect(KNOWN_TEMPLATES).toHaveLength(12);
    expect([...KNOWN_TEMPLATES]).toEqual([...KNOWN_TEMPLATES].sort());
    // Nothing was created for a template that doesn't exist.
    expect(readdirSync(dir)).toEqual([]);
  });

  it("asks for the Node.js that the project's tests need, in the project and in create-actuate itself", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "ca-")), "n");
    await scaffold({ dir, log: quiet });
    expect(MIN_NODE).toBe("22.13");
    expect(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).engines).toEqual({ node: ">=22.13" });
    expect(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).engines).toEqual({ node: ">=22.13" });
  });

  it("states the deploy budget in AGENTS.md as the Limits page does, with the link", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "ca-")), "d");
    await scaffold({ dir, log: quiet });
    const agents = readFileSync(join(dir, "AGENTS.md"), "utf8");
    expect(agents).toContain("Every deploy that reaches\n   the platform counts against the monthly deploy budget, including one the platform refuses.");
    expect(agents).toContain("stops on its own check errors before it uploads, and that, like `--dry-run`, uses none.");
    expect(agents).toContain("https://actuate.run/docs/reference/limits/#deploy-budget");
    expect(agents).not.toContain("failed ones included");
  });
});

describe("parseCreateArgs (what npm leaves of the command line)", () => {
  it("reads the arguments as written after --", () => {
    expect(parseCreateArgs(["my-bot", "--template", "lead-intake", "--ref", "v1"])).toEqual({ dir: "my-bot", template: "lead-intake", ref: "v1", help: false, notes: [] });
    expect(parseCreateArgs([])).toEqual({ help: false, notes: [] });
    expect(parseCreateArgs(["-t", "daily-report"])).toMatchObject({ template: "daily-report" });
    expect(parseCreateArgs(["-h"]).help).toBe(true);
  });

  it("recovers --template when npm took it: `npm create actuate my-bot --template lead-intake`", () => {
    // npm sets its own "template" setting to true and passes the value on as one more positional.
    const args = parseCreateArgs(["my-bot", "lead-intake"], { npm_config_template: "true" });
    expect(args).toMatchObject({ dir: "my-bot", template: "lead-intake" });
    expect(args.notes).toEqual(['npm took --template for itself; using template "lead-intake". Put -- before the flags next time: npm create actuate my-bot -- --template <name>']);
    // No folder given: the one positional is the template.
    expect(parseCreateArgs(["lead-intake"], { npm_config_template: "true" })).toMatchObject({ template: "lead-intake" });
    expect(parseCreateArgs(["lead-intake"], { npm_config_template: "true" }).dir).toBeUndefined();
    // -t, and --template=<name> (where npm holds the value itself).
    expect(parseCreateArgs(["my-bot", "lead-intake"], { npm_config_t: "true" })).toMatchObject({ dir: "my-bot", template: "lead-intake" });
    expect(parseCreateArgs(["my-bot"], { npm_config_template: "lead-intake" })).toMatchObject({ dir: "my-bot", template: "lead-intake" });
    expect(parseCreateArgs(["my-bot", "v1"], { npm_config_template: "lead-intake", npm_config_ref: "true" })).toMatchObject({ dir: "my-bot", template: "lead-intake", ref: "v1" });
  });

  it("prefers what was passed after -- over npm's settings, and says nothing then", () => {
    expect(parseCreateArgs(["my-bot", "--template", "refund-order"], { npm_config_template: "lead-intake" })).toEqual({ dir: "my-bot", template: "refund-order", help: false, notes: [] });
  });

  it("refuses, with the command to run, when it can't tell which argument is which", () => {
    expect(() => parseCreateArgs(["my-bot", "lead-intake", "v1"], { npm_config_template: "true", npm_config_ref: "true" })).toThrow(/npm took --template and --ref for itself.*\n  npm create actuate my-bot -- --template <name>/s);
    expect(() => parseCreateArgs([], { npm_config_template: "true" })).toThrow(/npm took --template for itself/);
    expect(() => parseCreateArgs(["my-bot", "lead-intake"])).toThrow(/Too many arguments: lead-intake/);
  });
});

describe("versions", () => {
  it("scaffolds projects on this release's SDK and CLI, not a hard-coded range", async () => {
    const own = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    const fixed = JSON.parse(readFileSync(new URL("../../../.changeset/config.json", import.meta.url), "utf8")).fixed as string[][];
    // create-actuate's version only tracks the SDK's if changesets releases them together.
    expect(fixed.find((g) => g.includes("create-actuate"))).toEqual(expect.arrayContaining(["@actuate/sdk", "@actuate/cli"]));
    const dir = join(mkdtempSync(join(tmpdir(), "ca-")), "v");
    await scaffold({ dir, log: quiet });
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    expect(pkg.dependencies["@actuate/sdk"]).toBe(`^${own}`);
    expect(pkg.devDependencies["@actuate/cli"]).toBe(`^${own}`);
  });
});
