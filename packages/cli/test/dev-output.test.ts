/** What `actuate dev` prints around Wrangler: the plan warning in its banner, and Wrangler's own lines it leaves out. */
import { describe, expect, it } from "vitest";
import type { ResolvedPlan } from "../src/account.js";
import { capabilityWarning, wranglerEnv, wranglerOutputFilter } from "../src/dev.js";
import { PLANS } from "../src/plans.js";

const filtered = (text: string) => {
  const keep = wranglerOutputFilter();
  return text.split("\n").filter(keep);
};

describe("wranglerOutputFilter", () => {
  it("drops the .dev.vars note, the AI-agent block and repeated blank lines, and keeps the rest", () => {
    // Wrangler 4.156 as `actuate dev` starts it, in a session it takes for an AI agent.
    const out = filtered(
      [
        "",
        "",
        "Using secrets defined in .dev.vars",
        "Your Worker has access to the following bindings:",
        "Binding                                  Resource                  Mode",
        'env.ACTUATE_CONFIG ("(hidden)")          Environment Variable      local',
        "",
        "⎔ Starting local server...",
        "Wrangler detected this dev session is running in an AI agent.",
        "The Local Explorer API is available at http://localhost:8787/cdn-cgi/local/explorer/api",
        "Useful routes:",
        "  GET http://localhost:8787/cdn-cgi/local/explorer/api/local/workers - local Workers and bindings",
        "  POST http://localhost:8787/cdn-cgi/local/explorer/api/local/observability/query - run a read-only SQL query. Example:",
        `    curl -X POST http://localhost:8787/cdn-cgi/local/explorer/api/local/observability/query -d '{"sql":"SELECT 1"}'`,
        "If the routes above don't cover what you need, fetch the full OpenAPI schema (large - use only as a last resort):",
        "  GET http://localhost:8787/cdn-cgi/local/explorer/api - OpenAPI schema",
        "[wrangler:info] Ready on http://localhost:8787",
        "Hello, Aina!",
        "  an indented line the actuator logged",
      ].join("\n"),
    );
    expect(out).toEqual([
      "",
      "Your Worker has access to the following bindings:",
      "Binding                                  Resource                  Mode",
      'env.ACTUATE_CONFIG ("(hidden)")          Environment Variable      local',
      "",
      "⎔ Starting local server...",
      "[wrangler:info] Ready on http://localhost:8787",
      "Hello, Aina!",
      "  an indented line the actuator logged",
    ]);
  });

  it("drops the Request.cf warning and its stack trace, and nothing after it", () => {
    // Wrangler 4.156 with no network, as captured (it tries twice). Only an older Wrangler still prints this:
    // actuate dev turns the lookup off (wranglerEnv).
    const out = filtered(
      [
        "[wrangler:warn] Unable to fetch the `Request.cf` object! Falling back to a default placeholder...",
        "Error: connect ECONNREFUSED 127.0.0.1:9",
        "    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1638:16)",
        "    at TCPConnectWrap.callbackTrampoline (node:internal/async_hooks:130:17)",
        "[wrangler:warn] Unable to fetch the `Request.cf` object! Falling back to a default placeholder...",
        "Error: connect ECONNREFUSED 127.0.0.1:9",
        "    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1638:16)",
        "    at TCPConnectWrap.callbackTrampoline (node:internal/async_hooks:130:17)",
        "[wrangler:info] Ready on http://localhost:8787",
        "Error: the actuator's own error is not Wrangler's to hide",
        "    at run (actuator.ts:12:9)",
      ].join("\n"),
    );
    expect(out).toEqual(["[wrangler:info] Ready on http://localhost:8787", "Error: the actuator's own error is not Wrangler's to hide", "    at run (actuator.ts:12:9)"]);
    // The same warning as Wrangler's logger frames it in colour, with the cause indented under it.
    const framed = filtered(
      [
        "\u001b[33m▲ \u001b[43;33m[\u001b[43;30mWARNING\u001b[43;33m]\u001b[0m \u001b[1mUnable to fetch the `Request.cf` object! Falling back to a default placeholder...\u001b[0m",
        "",
        "  \u001b[2mTypeError: fetch failed",
        "      at node:internal/deps/undici/undici:13510:13",
        "    [cause]: Error: getaddrinfo ENOTFOUND workers.cloudflare.com",
        "  }\u001b[22m",
        "",
        "Error: the actuator's own error, straight after the trace's own",
        "TypeError: and a second one",
      ].join("\n"),
    );
    // The trace's own error line was the indented TypeError, so the unindented ones after it are the actuator's.
    expect(framed).toEqual(["Error: the actuator's own error, straight after the trace's own", "TypeError: and a second one"]);
  });

  it("keeps a note about a .dev.vars that isn't the generated one, and lines that only mention the phrases", () => {
    expect(filtered("Using secrets defined in ../.dev.vars\nUsing secrets defined in process.env\nSet it in .dev.vars")).toHaveLength(3);
  });
});

describe("wranglerEnv", () => {
  it("hides Wrangler's banner, skips its Request.cf lookup and its metrics, and lets the developer's own settings win", () => {
    expect(wranglerEnv({ PATH: "/bin" }, false)).toEqual({ PATH: "/bin", WRANGLER_HIDE_BANNER: "true", CLOUDFLARE_CF_FETCH_ENABLED: "false", WRANGLER_SEND_METRICS: "false" });
    expect(wranglerEnv({ WRANGLER_HIDE_BANNER: "false", CLOUDFLARE_CF_FETCH_ENABLED: "true", WRANGLER_SEND_METRICS: "true" }, false)).toEqual({
      WRANGLER_HIDE_BANNER: "false",
      CLOUDFLARE_CF_FETCH_ENABLED: "true",
      WRANGLER_SEND_METRICS: "false",
    });
  });

  it("keeps colour when actuate dev itself writes to a terminal, unless the developer chose", () => {
    expect(wranglerEnv({}, true).FORCE_COLOR).toBe("1");
    expect(wranglerEnv({}, false).FORCE_COLOR).toBeUndefined();
    expect(wranglerEnv({ NO_COLOR: "1" }, true).FORCE_COLOR).toBeUndefined();
    expect(wranglerEnv({ FORCE_COLOR: "0" }, true).FORCE_COLOR).toBe("0");
  });
});

describe("capabilityWarning (the dev banner)", () => {
  const plan = (source: ResolvedPlan["source"], id: "sandbox" | "maker" = "sandbox", loggedIn = false): ResolvedPlan => ({ plan: PLANS[id], source, loggedIn });

  it("says nothing when the plan has every capability", () => {
    expect(capabilityWarning(plan("default"), [], false)).toBeNull();
  });

  it("warns on a defaulted Sandbox that payment runs here but would not deploy", () => {
    const text = capabilityWarning(plan("default"), ["payment"], false)!;
    expect(text).toContain("⚠  The Sandbox plan cannot use payment. Upgrade to Maker for payment providers.");
    expect(text).toContain("ctx.payment still works here, because the Sandbox plan is only the default (not logged in), but the platform will refuse to deploy this actuator on it.");
    expect(text).toContain("npx actuate dev --plan maker, or npx actuate login");
    expect(capabilityWarning(plan("default"), ["payment", "llm"], false)).toContain("ctx.payment and ctx.llm still work here");
  });

  it("warns for a chosen plan that the calls fail here too, or that --no-guards lets them through", () => {
    expect(capabilityWarning(plan("--plan"), ["payment"], true)).toContain("With the guards on, calls on ctx.payment fail here too, with the platform's message.");
    expect(capabilityWarning(plan("--plan"), ["payment"], false)).toContain("With --no-guards, ctx.payment still works here, but not once deployed on this plan.");
    expect(capabilityWarning(plan("--plan"), ["payment"], true)).toContain("The Sandbox plan (from --plan) has no payment: the platform will refuse to deploy this actuator.");
  });
});
