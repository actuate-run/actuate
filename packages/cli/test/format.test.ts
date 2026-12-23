import { describe, expect, it } from "vitest";
import { costLine, eventPayloadHint, formatRun, formatRunList, nextSteps } from "../src/format.js";

const waiting = {
  runId: "run_1",
  status: "WAITING",
  trigger: { kind: "api" },
  passes: 1,
  createdAt: Date.UTC(2026, 0, 5),
  usage: { statements: 9, rowsRead: 20, rowsWritten: 9 },
  steps: [
    { name: "draft", status: "COMPLETED", attempts: 1 },
    { name: "manager ok", status: "WAITING_APPROVAL", wakeAt: Date.UTC(2026, 0, 6) },
    { name: "paid", status: "WAITING_EVENT", event: "payment.run_1" },
  ],
  logs: [{ ts: Date.UTC(2026, 0, 5), level: "info", message: "Approval requested", data: { step: "manager ok" } }],
};

describe("formatting runs", () => {
  it("shows cost, steps, logs and the commands that move the run on", () => {
    expect(formatRun(waiting, " --local")).toBe(
      [
        "run_1  WAITING  api  2026-01-05T00:00:00.000Z",
        "  1 pass · 9 rows written · 20 rows read",
        "  step  COMPLETED        draft",
        "  step  WAITING_APPROVAL manager ok  expires 2026-01-06T00:00:00.000Z",
        "  step  WAITING_EVENT    paid  event payment.run_1",
        "  2026-01-05T00:00:00.000Z  info  Approval requested",
        '        {"step":"manager ok"}',
        "",
        "Next",
        "  npx actuate approve run_1 --step 'manager ok' --local    (or: npx actuate reject ...)",
        // A payment event: the hint is the payload that pays, not {} (which actuators treat as unpaid).
        `  npx actuate event payment.run_1 '{"status":"paid"}' --local`,
      ].join("\n"),
    );
  });

  it("suggests commands that run in a new project: npx actuate, and a payload that fits the event", () => {
    const run = (steps: Array<{ name: string; status: string; event?: string }>) => nextSteps({ runId: "run_1", status: "WAITING", steps }, " --local");
    expect(run([{ name: "reply", status: "WAITING_EVENT", event: "reply.run_1" }])).toEqual(["npx actuate event reply.run_1 '{}' --local"]);
    expect(run([{ name: "deposit", status: "WAITING_EVENT", event: "payment.run_1" }])).toEqual([`npx actuate event payment.run_1 '{"status":"paid"}' --local`]);
    expect(run([{ name: "ask", status: "WAITING_INPUT" }])).toEqual(['npx actuate answer run_1 "<your answer>" --step ask --local']);
    expect(eventPayloadHint("payments.x")).toBe("{}");
    for (const line of run([{ name: "ok", status: "WAITING_APPROVAL" }, { name: "ask", status: "WAITING_INPUT" }, { name: "e", status: "WAITING_EVENT", event: "x" }])) {
      expect(line).toMatch(/^npx actuate /);
    }
  });

  it("shows the output or the error of a settled run, and no next steps", () => {
    expect(formatRun({ runId: "r", status: "COMPLETED", passes: 2, output: { ok: true } })).toBe("r  COMPLETED\n  2 passes\n  output {\"ok\":true}");
    expect(formatRun({ runId: "r", status: "FAILED", passes: 1, error: { name: "ActuatorError", message: "boom" } })).toContain("  error  ActuatorError: boom");
    // A ToolError leads with its code, and shows its details on the next line.
    const refused = formatRun({ runId: "r", status: "FAILED", passes: 1, error: { name: "ToolError", code: "CARD_DECLINED", retryable: false, message: "declined" } });
    expect(refused).toContain("  error  CARD_DECLINED: declined");
    const busy = formatRun({ runId: "r", status: "FAILED", passes: 1, error: { name: "ToolError", code: "BUSY", retryable: true, message: "try later", details: { after: 60 } } });
    expect(busy).toContain(`  error  BUSY (retryable): try later\n         {"after":60}`);
    expect(nextSteps({ runId: "r", status: "COMPLETED", steps: [{ name: "x", status: "WAITING_INPUT" }] }, "")).toEqual([]);
    expect(costLine({ runId: "r", status: "WAITING" })).toBe("0 passes");
  });

  it("lists runs as a table, with rows when the server reports them", () => {
    const list = formatRunList([waiting, { runId: "run_2", status: "COMPLETED", passes: 2, createdAt: Date.UTC(2026, 0, 4), trigger: { kind: "cron", cron: "0 9 * * *" } }]);
    expect(list.split("\n")).toEqual([
      "RUN    STATUS     PASSES  ROWS W/R  STARTED                   TRIGGER",
      "run_1  WAITING    1       9/20      2026-01-05T00:00:00.000Z  api",
      "run_2  COMPLETED  2                 2026-01-04T00:00:00.000Z  cron 0 9 * * *",
    ]);
    expect(formatRunList([])).toBe("No runs yet.");
  });
});
