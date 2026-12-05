import type { Capability } from "@actuate/sdk";

/**
 * The hosted platform's plan rules that decide whether a deploy is accepted
 * and what a run may do, mirrored so the CLI can check them before anything
 * is uploaded. The platform is authoritative: when you are logged in, the
 * numbers come from your account (`GET /v1/me`) and these are only the
 * fallback. No Node imports: `actuate dev` bundles this file into workerd.
 */
export type PlanId = "sandbox" | "maker" | "agency";
export const PLAN_IDS: readonly PlanId[] = ["sandbox", "maker", "agency"];

export interface PlanRules {
  id: PlanId;
  name: string;
  /** Capabilities whose providers this plan may use. */
  capabilities: readonly Capability[];
  /**
   * Provider kinds the plan may use, per capability; a capability not listed allows every kind. A provider of another
   * kind (kept from a higher plan) doesn't count as configured, and the platform refuses sends through it.
   * Optional so a hand-built `PlanRules` from before it still type-checks; missing means every kind.
   */
  providerKinds?: Partial<Record<"messaging" | "payment" | "llm", readonly string[]>>;
  maxActuators: number;
  /** Longest single sleep or wait; null means unlimited. */
  maxSleepMs: number | null;
  limits: {
    cronsPerActuator: number;
    minCronIntervalMinutes: number;
    passesPerRun: number;
    deploysPerDay: number;
    deploysPerMonth: number;
    /** Messages a day through messaging providers, approval and input links included; null: no cap. Enforced by the platform only. */
    messagesPerDay?: number | null;
  };
}

const DAY = 86_400_000;

export const PLANS: Record<PlanId, PlanRules> = {
  sandbox: {
    id: "sandbox",
    name: "Sandbox",
    // Messaging through Telegram or a custom webhook, 50 messages a day; no payment or LLM.
    capabilities: ["messaging", "http"],
    providerKinds: { messaging: ["telegram", "custom-webhook"] },
    maxActuators: 2,
    maxSleepMs: 7 * DAY,
    limits: { cronsPerActuator: 3, minCronIntervalMinutes: 60, passesPerRun: 200, deploysPerDay: 30, deploysPerMonth: 300, messagesPerDay: 50 },
  },
  maker: {
    id: "maker",
    name: "Maker",
    capabilities: ["messaging", "payment", "llm", "http"],
    providerKinds: {},
    maxActuators: 15,
    maxSleepMs: null,
    limits: { cronsPerActuator: 5, minCronIntervalMinutes: 1, passesPerRun: 1_000, deploysPerDay: 200, deploysPerMonth: 2_000, messagesPerDay: null },
  },
  agency: {
    id: "agency",
    name: "Agency",
    capabilities: ["messaging", "payment", "llm", "http"],
    providerKinds: {},
    maxActuators: 50,
    maxSleepMs: null,
    limits: { cronsPerActuator: 5, minCronIntervalMinutes: 1, passesPerRun: 1_000, deploysPerDay: 500, deploysPerMonth: 5_000, messagesPerDay: null },
  },
};

/** Guards on one pass, the same on every plan. */
export const PASS_LIMITS = {
  /** Wall time before the pass is abandoned. */
  wallMs: 30_000,
  /** ctx.db calls per pass. */
  dbStatements: 1_000,
  /** Steps written per pass. */
  stepWrites: 1_000,
  /** Billed rows written per pass, journal included. */
  rowsWritten: 20_000,
  /** Billed rows read per pass, journal included. */
  rowsRead: 5_000_000,
  /** Outbound ctx.http requests per pass. */
  httpRequests: 50,
  /** Bytes of bound parameters in one statement. */
  paramBytes: 1024 * 1024,
  /** Bytes of one step's stored result (JSON). */
  stepOutputBytes: 1024 * 1024,
  /** Retries a single step may request. */
  maxRetries: 10,
} as const;

/** Largest bundle the platform accepts. */
export const MAX_BUNDLE_BYTES = 5 * 1024 * 1024;

export function isPlanId(value: unknown): value is PlanId {
  return typeof value === "string" && (PLAN_IDS as readonly string[]).includes(value);
}

/**
 * The account's plan as `GET /v1/me` reports it (`plan` and `planDetails`),
 * over the local mirror, so a limit the platform changed wins.
 */
export function planFromAccount(me: { plan?: unknown; planDetails?: unknown }): PlanRules | null {
  if (!isPlanId(me.plan)) return null;
  const base = PLANS[me.plan];
  const d = (me.planDetails ?? {}) as Partial<PlanRules> & { limits?: Partial<PlanRules["limits"]> };
  const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
  // Only well-formed lists of kinds: anything else falls back to the mirror (an older platform sends none).
  const kinds =
    d.providerKinds && typeof d.providerKinds === "object" && Object.values(d.providerKinds).every((k) => Array.isArray(k) && k.every((x) => typeof x === "string"))
      ? (d.providerKinds as NonNullable<PlanRules["providerKinds"]>)
      : (base.providerKinds ?? {});
  const messages = d.limits?.messagesPerDay;
  return {
    id: base.id,
    name: typeof d.name === "string" ? d.name : base.name,
    capabilities: Array.isArray(d.capabilities) ? (d.capabilities as Capability[]) : base.capabilities,
    providerKinds: kinds,
    maxActuators: num(d.maxActuators, base.maxActuators),
    maxSleepMs: d.maxSleepMs === null ? null : typeof d.maxSleepMs === "number" ? d.maxSleepMs : base.maxSleepMs,
    limits: {
      cronsPerActuator: num(d.limits?.cronsPerActuator, base.limits.cronsPerActuator),
      minCronIntervalMinutes: num(d.limits?.minCronIntervalMinutes, base.limits.minCronIntervalMinutes),
      passesPerRun: num(d.limits?.passesPerRun, base.limits.passesPerRun),
      deploysPerDay: num(d.limits?.deploysPerDay, base.limits.deploysPerDay),
      deploysPerMonth: num(d.limits?.deploysPerMonth, base.limits.deploysPerMonth),
      messagesPerDay: messages === null ? null : typeof messages === "number" && Number.isFinite(messages) ? messages : (base.limits.messagesPerDay ?? null),
    },
  };
}

/** Whether the plan may use a provider of this kind: its capability is on the plan, and the kind on its list, if any. */
export function planAllowsProvider(plan: Pick<PlanRules, "capabilities" | "providerKinds">, capability: string, kind: string): boolean {
  if (!(plan.capabilities as readonly string[]).includes(capability)) return false;
  const kinds = plan.providerKinds?.[capability as keyof NonNullable<PlanRules["providerKinds"]>];
  return kinds === undefined || kinds.includes(kind);
}

const CAPABILITY_NAMES: Record<string, string> = { messaging: "messaging", payment: "payment", llm: "LLM" };

/** The platform's refusal for capabilities a plan lacks: what upgrading adds (the hosted platform words it the same way). */
export function capabilityRefusal(plan: Pick<PlanRules, "name">, disallowed: readonly string[]): string {
  const names = disallowed.map((c) => CAPABILITY_NAMES[c] ?? c);
  const joined = names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `The ${plan.name} plan cannot use ${disallowed.join(", ")}. Upgrade to Maker for ${joined} providers.`;
}

/** How the platform names a messaging kind, and the kinds a plan allows ("Telegram or a custom webhook"). */
const KIND_NAMES: Record<string, string> = { telegram: "Telegram", whatsapp: "WhatsApp", slack: "Slack", discord: "Discord", resend: "email (Resend)", "custom-webhook": "a custom webhook" };
export const providerKindName = (kind: string): string => KIND_NAMES[kind] ?? kind;
export function kindsText(kinds: readonly string[]): string {
  const names = kinds.map(providerKindName);
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/**
 * The refusal for a send through a messaging kind the plan doesn't allow, as `actuate dev` words it (the platform says
 * the same of a channel kept from a higher plan), or null when the plan allows it.
 */
export function messagingKindRefusal(plan: Pick<PlanRules, "name" | "capabilities" | "providerKinds">, kind: string): string | null {
  const kinds = plan.providerKinds?.messaging;
  if (!kinds || kinds.includes(kind)) return null;
  return `The ${plan.name} plan sends messages through ${kindsText(kinds)} only, not ${providerKindName(kind)}. Upgrade to Maker to send through ${providerKindName(kind)}.`;
}
