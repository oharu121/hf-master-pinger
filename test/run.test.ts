import { expect, test } from "vitest";
import { runOnce } from "../src/index";
import type { Env } from "../src/io";

const N8N = "https://oharu121-n8n-workflow.hf.space";
const POC = "https://oharu121-agentic-sql-poc.hf.space/healthz";
const RESTART = "https://huggingface.co/api/spaces/oharu121/n8n-workflow/restart";
const DISCORD = "https://discord.test/hook";
const at = (hour: number) => Date.UTC(2027, 0, 1, hour, 7);

type Reply = () => Response;
type Call = { url: string; method: string; auth: string | null; body: string };

function setup(options: {
  stages?: Record<string, string>;
  replies?: Record<string, Reply>;
  env?: Partial<Env>;
  stored?: string;
} = {}) {
  const stages = { "n8n-workflow": "RUNNING", "agentic-sql-poc": "RUNNING", ...options.stages };
  const calls: Call[] = [];
  const kv = new Map<string, string>();
  if (options.stored !== undefined) kv.set("state", options.stored);
  const replies: Record<string, Reply> = {
    "https://huggingface.co/api/spaces": () =>
      Response.json(Object.entries(stages).map(([name, stage]) => ({ id: `oharu121/${name}`, runtime: { stage } }))),
    [RESTART]: () => Response.json({ stage: "APP_STARTING" }),
    [`${N8N}/healthz/readiness`]: () => Response.json({ status: "ok" }),
    [DISCORD]: () => new Response(null, { status: 204 }),
    ...options.replies,
  };
  const env = {
    STATE: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => void kv.set(key, value),
    },
    DRY_RUN: "false",
    N8N_READINESS_URL: `${N8N}/healthz/readiness`,
    KEEP_AWAKE: '["agentic-sql-poc"]',
    PING_EVERY_HOURS: "6",
    HF_RESTART_TOKEN: "test-token",
    DISCORD_WEBHOOK_URL: DISCORD,
    ...options.env,
  } as Env;
  const deps = {
    sleep: async () => {},
    fetch: async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: new Headers(init?.headers).get("authorization"),
        body: String(init?.body ?? ""),
      });
      return (replies[url.split("?")[0]!] ?? (() => new Response("ok")))();
    },
  };
  return {
    calls,
    replies,
    run: (hour = 7) => runOnce(env, at(hour), deps),
    state: () => JSON.parse(kv.get("state")!),
    pings: () => JSON.parse(kv.get("pings") ?? "{}"),
    to: (url: string) => calls.filter((call) => call.url === url),
  };
}

const down: Reply = () => Response.json({ status: "error" }, { status: 503 });
const failing = { [`${N8N}/healthz/readiness`]: down };
const failed = (failures: number) => JSON.stringify({ failures, starting: 0, restarts: 0, lastAlert: null });

test("a healthy run saves zero failures and sends nothing", async () => {
  const t = setup();
  await t.run();
  expect(t.state().failures).toBe(0);
  expect(t.to(DISCORD)).toHaveLength(0);
  expect(t.to(RESTART)).toHaveLength(0);
});

test("HTML with status 200 is not ready", async () => {
  const t = setup({ replies: { [`${N8N}/healthz/readiness`]: () => new Response("<!DOCTYPE html>") } });
  await t.run();
  expect(t.state().failures).toBe(1);
});

test("a failed attempt is repeated once before it counts", async () => {
  let first = true;
  const t = setup({
    replies: {
      [`${N8N}/healthz/readiness`]: () => {
        if (!first) return Response.json({ status: "ok" });
        first = false;
        throw new Error("timeout");
      },
    },
  });
  await t.run();
  expect(t.state().failures).toBe(0);
});

test("the third failure restarts once, without a factory rebuild, and alerts", async () => {
  const t = setup({ stored: failed(2), replies: failing });
  await t.run();
  expect(t.to(RESTART)).toMatchObject([{ method: "POST", auth: "Bearer test-token" }]);
  expect(t.calls.some((call) => call.url.includes("factory"))).toBe(false);
  expect(t.to(DISCORD)).toHaveLength(1);
  expect(t.state()).toMatchObject({ failures: 3, restarts: 1, lastAlert: "restart-1" });
});

test("a refused restart is named in the alert", async () => {
  const t = setup({
    stored: failed(2),
    replies: { ...failing, [RESTART]: () => new Response("no", { status: 401 }) },
  });
  await t.run();
  expect(t.to(DISCORD)[0]!.body).toContain("401");
});

test("a 429 from the Space list never leads to a restart", async () => {
  const t = setup({
    stored: failed(9),
    replies: { ...failing, "https://huggingface.co/api/spaces": () => new Response("slow down", { status: 429 }) },
  });
  await t.run();
  expect(t.to(RESTART)).toHaveLength(0);
});

test.each(["not json", "null", '{"failures":"many"}'])("an unreadable KV record counts as zero failures: %s", async (stored) => {
  const t = setup({ stored, replies: failing });
  await t.run();
  expect(t.state()).toMatchObject({ failures: 1, restarts: 0 });
});

test("a Discord failure still saves the counters and retries the alert next run", async () => {
  const stages = { "rag-demo": "RUNNING", "keiba-oracle": "SLEEPING" };
  const t = setup({ stored: failed(2), stages, replies: { ...failing, [DISCORD]: () => new Response("", { status: 429 }) } });
  await t.run();
  expect(t.state()).toMatchObject({ failures: 3, lastAlert: null });
  t.replies[DISCORD] = () => new Response(null, { status: 204 });
  await t.run(8);
  expect(t.to(DISCORD)).toHaveLength(2);
  expect(t.state().lastAlert).toBe("held");
});

test("dry run sends no request to the restart URL", async () => {
  const t = setup({ stored: failed(2), replies: failing, env: { DRY_RUN: "true" } });
  await t.run();
  expect(t.to(RESTART)).toHaveLength(0);
  expect(t.to(DISCORD)[0]!.body).toContain("Dry run");
});

test("only an exact \"false\" turns restarts on", async () => {
  const t = setup({ stored: failed(2), replies: failing, env: { DRY_RUN: "" } });
  await t.run();
  expect(t.to(RESTART)).toHaveLength(0);
});

test("the token is never sent to hf.space or Discord", async () => {
  const t = setup({ stored: failed(2), replies: failing });
  await t.run(6);
  const withToken = t.calls.filter((call) => call.auth !== null).map((call) => new URL(call.url).host);
  expect(new Set(withToken)).toEqual(new Set(["huggingface.co"]));
  expect(t.calls.some((call) => call.body.includes("test-token"))).toBe(false);
});

test("kept Spaces are pinged at 06:07 UTC and not at 07:07 UTC", async () => {
  const t = setup();
  await t.run(7);
  expect(t.to(POC)).toHaveLength(0);
  await t.run(6);
  expect(t.to(POC)).toHaveLength(1);
});

test("a sleeping kept Space is not called when three slots are used", async () => {
  const stages = { "agentic-sql-poc": "SLEEPING", "rag-demo": "RUNNING", "hf-master-pinger": "RUNNING" };
  const full = setup({ stages });
  await full.run(6);
  expect(full.to(POC)).toHaveLength(0);
  const free = setup({ stages: { ...stages, "hf-master-pinger": "PAUSED" } });
  await free.run(6);
  expect(free.to(POC)).toHaveLength(1);
});

test("waking one sleeper counts against the next one", async () => {
  const t = setup({
    stages: { "agentic-sql-poc": "SLEEPING", "rag-demo": "SLEEPING", "hf-master-pinger": "RUNNING" },
    env: { KEEP_AWAKE: '["agentic-sql-poc","rag-demo"]' },
  });
  await t.run(6);
  expect(t.calls.filter((call) => call.url.endsWith(".hf.space/healthz"))).toHaveLength(1);
});

test("sleeping n8n is woken through /healthz", async () => {
  const t = setup({ stages: { "n8n-workflow": "SLEEPING" } });
  await t.run();
  expect(t.to(`${N8N}/healthz`)).toHaveLength(1);
  expect(t.to(`${N8N}/healthz/readiness`)).toHaveLength(0);
});

const unavailable: Reply = () => new Response("<h1>Space is down</h1>", { status: 503 });

test("the second failed call to a kept Space alerts once, with the stage and the answer", async () => {
  const t = setup({ stages: { "agentic-sql-poc": "SLEEPING" }, replies: { [POC]: unavailable } });
  await t.run(6);
  expect(t.to(DISCORD)).toHaveLength(0);
  await t.run(12);
  await t.run(18);
  expect(t.to(DISCORD)).toHaveLength(1);
  const body = t.to(DISCORD)[0]!.body;
  expect(body).toContain("agentic-sql-poc failed 2 calls in a row");
  expect(body).toContain("SLEEPING");
  expect(body).toContain("503 Space is down");
  expect(t.to(RESTART)).toHaveLength(0);
  expect(t.state().failures).toBe(0);
});

test("a kept Space that answers again is reported once and forgotten", async () => {
  const t = setup({ replies: { [POC]: unavailable } });
  await t.run(0);
  await t.run(6);
  t.replies[POC] = () => new Response("ok");
  await t.run(12);
  await t.run(18);
  expect(t.to(DISCORD)).toHaveLength(2);
  expect(t.to(DISCORD)[1]!.body).toContain("answers again");
  expect(t.pings()).toEqual({});
});

test("one failed call followed by a good one sends nothing", async () => {
  const t = setup({ replies: { [POC]: unavailable } });
  await t.run(0);
  t.replies[POC] = () => new Response("ok");
  await t.run(6);
  expect(t.to(DISCORD)).toHaveLength(0);
  expect(t.pings()).toEqual({});
});

test("an alert that Discord refuses is sent again on the next run", async () => {
  const t = setup({ replies: { [POC]: unavailable, [DISCORD]: () => new Response("", { status: 429 }) } });
  await t.run(0);
  await t.run(6);
  expect(t.pings()).toEqual({ "agentic-sql-poc": { failures: 2, alerted: false } });
  t.replies[DISCORD] = () => new Response(null, { status: 204 });
  await t.run(12);
  expect(t.pings()).toEqual({ "agentic-sql-poc": { failures: 3, alerted: true } });
});

test("a kept Space asleep without a free slot alerts without being called", async () => {
  const t = setup({ stages: { "agentic-sql-poc": "SLEEPING", "rag-demo": "RUNNING", "hf-master-pinger": "RUNNING" } });
  await t.run(0);
  await t.run(6);
  expect(t.to(POC)).toHaveLength(0);
  expect(t.to(DISCORD)[0]!.body).toContain("3 of 3 slots");
});

test("a paused kept Space is neither called nor reported", async () => {
  const t = setup({ stages: { "agentic-sql-poc": "PAUSED" } });
  await t.run(0);
  await t.run(6);
  await t.run(12);
  expect(t.to(POC)).toHaveLength(0);
  expect(t.to(DISCORD)).toHaveLength(0);
});
