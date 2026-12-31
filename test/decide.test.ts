import { expect, test } from "vitest";
import { canWake, decide, slotsUsed, type Input, type State } from "../src/decide";

const zero: State = { failures: 0, starting: 0, restarts: 0, lastAlert: null };
const run = (over: Partial<Input> & { s?: Partial<State> }) => {
  const { s, ...rest } = over;
  return decide({ state: { ...zero, ...s }, n8nStage: "RUNNING", ready: false, others: [], ...rest });
};
const poc = { name: "agentic-sql-poc", stage: "RUNNING" };
const rag = { name: "rag-demo", stage: "RUNNING" };
const keiba = { name: "keiba-oracle", stage: "SLEEPING" };

test("ready clears every counter and reports recovery once", () => {
  const d = run({ ready: true, s: { failures: 5, starting: 1, restarts: 1, lastAlert: "restart-1" } });
  expect(d.next).toMatchObject({ failures: 0, starting: 0, restarts: 0 });
  expect(d.restart).toBe(false);
  expect(d.alert?.key).toBe("ok");
  expect(run({ ready: true, s: { lastAlert: "ok" } }).alert).toBeNull();
  expect(run({ ready: true }).alert).toBeNull();
});

test("two failures do not restart or alert", () => {
  const d = run({ s: { failures: 1 } });
  expect(d).toMatchObject({ restart: false, alert: null, next: { failures: 2 } });
});

test("third failure restarts when two slots are used", () => {
  const d = run({ s: { failures: 2 }, others: [poc, keiba] });
  expect(d).toMatchObject({ restart: true, next: { failures: 3, restarts: 1 }, alert: { key: "restart-1" } });
});

test("third failure restarts when three slots are used and nothing else sleeps", () => {
  expect(run({ s: { failures: 2 }, others: [poc, rag, { ...keiba, stage: "PAUSED" }] }).restart).toBe(true);
});

test("third failure holds when three slots are used and keiba-oracle sleeps", () => {
  const d = run({ s: { failures: 2 }, others: [poc, rag, keiba] });
  expect(d).toMatchObject({ restart: false, next: { restarts: 0 }, alert: { key: "held" } });
  expect(d.alert?.text).toContain("keiba-oracle");
});

test("a held restart goes ahead on the next run once the sleeper is paused", () => {
  const d = run({ s: { failures: 3, lastAlert: "held" }, others: [poc, rag, { ...keiba, stage: "PAUSED" }] });
  expect(d.restart).toBe(true);
});

test("second restart waits for the sixth failure", () => {
  expect(run({ s: { failures: 4, restarts: 1 } }).restart).toBe(false);
  expect(run({ s: { failures: 5, restarts: 1 } })).toMatchObject({ restart: true, next: { restarts: 2 } });
});

test("no third restart in one incident", () => {
  const d = run({ s: { failures: 8, restarts: 2 } });
  expect(d).toMatchObject({ restart: false, alert: { key: "gave-up" } });
  expect(run({ s: { failures: 50, restarts: 2, lastAlert: "gave-up" } })).toMatchObject({ restart: false, alert: null });
});

test("a runtime error counts as a failure", () => {
  expect(run({ n8nStage: "RUNTIME_ERROR", ready: null, s: { failures: 2 } }).restart).toBe(true);
});

test.each(["BUILDING", "RUNNING_BUILDING", "APP_STARTING", "RUNNING_APP_STARTING"])(
  "%s resets failures and never restarts",
  (n8nStage) => {
    const d = run({ n8nStage, ready: null, s: { failures: 2 } });
    expect(d).toMatchObject({ restart: false, alert: null, next: { failures: 0, starting: 1 } });
  },
);

test("starting after a restart still leaves three failures before the next one", () => {
  expect(run({ n8nStage: "APP_STARTING", ready: null, s: { failures: 3, restarts: 1 } }).next.failures).toBe(3);
});

test("three starting runs alert once", () => {
  const at = (starting: number, lastAlert: string | null) =>
    run({ n8nStage: "APP_STARTING", ready: null, s: { starting, lastAlert } }).alert?.key;
  expect([at(1, null), at(2, null), at(3, "starting")]).toEqual([undefined, "starting", undefined]);
});

test.each(["PAUSED", "STOPPED", "SLEEPING", "BUILD_ERROR", "CONFIG_ERROR", "NO_APP_FILE", "DELETING"])(
  "%s n8n is reported and not restarted",
  (n8nStage) => {
    const d = run({ n8nStage, ready: null, s: { failures: 9 } });
    expect(d.restart).toBe(false);
    expect(d.alert?.text).toContain(n8nStage);
  },
);

test("unknown stage never restarts, even at ten failures", () => {
  expect(run({ n8nStage: null, s: { failures: 9 } })).toMatchObject({ restart: false, alert: { key: "unknown-stage" } });
  expect(run({ n8nStage: "SOMETHING_NEW", s: { failures: 9 } }).restart).toBe(false);
});

test("the same alert is not repeated", () => {
  expect(run({ s: { failures: 3, lastAlert: "held" }, others: [poc, rag, keiba] }).alert).toBeNull();
});

test("slotsUsed counts only Spaces that hold a slot", () => {
  expect(slotsUsed(["RUNNING", "APP_STARTING", "RUNNING_BUILDING", "SLEEPING", "PAUSED", "RUNTIME_ERROR"])).toBe(3);
});

test("canWake is false when three slots are used or n8n is not running", () => {
  expect(canWake("RUNNING", 2)).toBe(true);
  expect(canWake("RUNNING", 3)).toBe(false);
  expect(canWake("APP_STARTING", 1)).toBe(false);
  expect(canWake(null, 1)).toBe(false);
});
