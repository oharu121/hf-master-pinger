import type { State } from "./decide";

const OWNER = "oharu121";
export const N8N = "n8n-workflow";
const HUB = "https://huggingface.co";
const TIMEOUT_MS = 120_000;
const API_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 15_000;
const STATE_KEY = "state";
const PINGS_KEY = "pings";
const DETAIL_LENGTH = 200;

export type Env = {
  STATE: Pick<KVNamespace, "get" | "put">;
  DRY_RUN: string;
  N8N_READINESS_URL: string;
  KEEP_AWAKE: string;
  PING_EVERY_HOURS: string;
  // Secrets, absent until they are set with `wrangler secret put`.
  HF_RESTART_TOKEN?: string;
  DISCORD_WEBHOOK_URL?: string;
};

export type Deps = {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
};

export type Space = { name: string; stage: string };

export const healthUrl = (name: string) => `https://${OWNER}-${name}.hf.space/healthz`;

// Error text can quote a URL, and the webhook URL is a secret, so only the kind is logged.
const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown error");

/** Calls the Hub API. This is the only place that sends the token. */
function hub(env: Env, deps: Deps, path: string, method = "GET"): Promise<Response> {
  const headers: Record<string, string> = env.HF_RESTART_TOKEN
    ? { Authorization: `Bearer ${env.HF_RESTART_TOKEN}` }
    : {};
  return deps.fetch(`${HUB}${path}`, { method, headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
}

/** The stage of every Space the API lists, or null when it cannot be read. */
export async function listStages(env: Env, deps: Deps): Promise<Space[] | null> {
  try {
    const res = await hub(env, deps, `/api/spaces?author=${OWNER}&expand[]=runtime`);
    if (!res.ok) {
      console.warn(`Space list answered ${res.status}`);
      return null;
    }
    const spaces = (await res.json()) as { id: string; runtime?: { stage?: string } }[];
    return spaces.map(({ id, runtime }) => ({ name: id.split("/")[1] ?? id, stage: runtime?.stage ?? "UNKNOWN" }));
  } catch (error) {
    console.warn(`Space list failed: ${errorName(error)}`);
    return null;
  }
}

/** True only for status 200 with a JSON status of "ok"; tries twice. */
export async function checkReady(url: string, deps: Deps): Promise<boolean> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) await deps.sleep(RETRY_DELAY_MS);
    try {
      const res = await deps.fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      const body = await res.text();
      if (res.status === 200 && (JSON.parse(body) as { status?: string } | null)?.status === "ok") return true;
      console.warn(`Readiness attempt ${attempt} answered ${res.status}`);
    } catch (error) {
      console.warn(`Readiness attempt ${attempt} failed: ${errorName(error)}`);
    }
  }
  return false;
}

/** Calls a Space. Returns null when it answered, or what went wrong. */
export async function ping(name: string, stage: string, deps: Deps): Promise<string | null> {
  let problem: string;
  try {
    const res = await deps.fetch(healthUrl(name), { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.ok) {
      await res.body?.cancel();
      console.log(`Ping ${name}: ${res.status}, stage ${stage}`);
      return null;
    }
    problem = `${res.status} ${plainText(await res.text())}`.trim();
  } catch (error) {
    problem = errorName(error);
  }
  console.warn(`Ping ${name} failed: ${problem}, stage ${stage}`);
  return problem;
}

/** The start of an error page or message, without its markup. */
function plainText(body: string): string {
  return body
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, DETAIL_LENGTH);
}

/** Returns what happened, in words that fit an alert. */
export async function restartN8n(env: Env, deps: Deps): Promise<string> {
  try {
    const res = await hub(env, deps, `/api/spaces/${OWNER}/${N8N}/restart`, "POST");
    await res.body?.cancel();
    return res.ok ? "Hugging Face accepted the restart." : `Hugging Face refused the restart with ${res.status}.`;
  } catch (error) {
    return `The restart request failed: ${errorName(error)}.`;
  }
}

/** Logs what the token may do, never the token or the account details. */
export async function logTokenScope(env: Env, deps: Deps): Promise<void> {
  if (!env.HF_RESTART_TOKEN) {
    console.log("HF_RESTART_TOKEN is not set");
    return;
  }
  try {
    const res = await hub(env, deps, "/api/whoami-v2");
    if (!res.ok) {
      console.warn(`Token check answered ${res.status}`);
      return;
    }
    const { auth } = (await res.json()) as {
      auth?: {
        accessToken?: {
          role?: string;
          fineGrained?: { scoped?: { entity?: { type?: string; name?: string }; permissions?: string[] }[] };
        };
      };
    };
    const token = auth?.accessToken;
    const scoped = token?.fineGrained?.scoped?.map(({ entity, permissions }) => ({
      type: entity?.type,
      name: entity?.name,
      permissions,
    }));
    console.log(`Token role ${token?.role}, scope ${JSON.stringify(scoped ?? [])}`);
  } catch (error) {
    console.warn(`Token check failed: ${errorName(error)}`);
  }
}

/** True once Discord has accepted the message. */
export async function sendDiscord(env: Env, text: string, deps: Deps): Promise<boolean> {
  if (!env.DISCORD_WEBHOOK_URL) {
    console.warn("DISCORD_WEBHOOK_URL is not set");
    return false;
  }
  try {
    const res = await deps.fetch(env.DISCORD_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (!res.ok) console.warn(`Discord answered ${res.status}`);
    return res.ok;
  } catch (error) {
    console.warn(`Discord failed: ${errorName(error)}`);
    return false;
  }
}

/** Reads the counters; a missing or damaged record counts as zero. */
export async function loadState(kv: Env["STATE"]): Promise<State> {
  const raw = await kv.get(STATE_KEY);
  let stored: Partial<Record<keyof State, unknown>> = {};
  try {
    stored = JSON.parse(raw ?? "{}") ?? {};
  } catch {
    console.warn("The stored state is not JSON, starting from zero");
  }
  const count = (value: unknown) => (Number.isInteger(value) && (value as number) >= 0 ? (value as number) : 0);
  return {
    failures: count(stored.failures),
    starting: count(stored.starting),
    restarts: count(stored.restarts),
    lastAlert: typeof stored.lastAlert === "string" ? stored.lastAlert : null,
  };
}

export async function saveState(kv: Env["STATE"], state: State): Promise<void> {
  await kv.put(STATE_KEY, JSON.stringify(state));
}

/** Failed calls in a row per kept Space, and whether Discord has been told. */
export type Pings = Record<string, { failures: number; alerted: boolean }>;

/** Reads the call record; a missing or damaged one counts as empty. */
export async function loadPings(kv: Env["STATE"]): Promise<Pings> {
  let stored: unknown;
  try {
    stored = JSON.parse((await kv.get(PINGS_KEY)) ?? "{}");
  } catch {
    console.warn("The stored pings are not JSON, starting from zero");
  }
  const pings: Pings = {};
  for (const [name, value] of Object.entries(stored ?? {})) {
    if (Number.isInteger(value?.failures)) pings[name] = { failures: value.failures, alerted: value.alerted === true };
  }
  return pings;
}

export async function savePings(kv: Env["STATE"], pings: Pings): Promise<void> {
  await kv.put(PINGS_KEY, JSON.stringify(pings));
}
