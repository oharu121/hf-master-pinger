export type State = {
  /** Failed checks in a row while n8n was supposed to be up. */
  failures: number;
  /** Runs in a row that found n8n building or starting. */
  starting: number;
  /** Restarts requested since n8n was last ready. */
  restarts: number;
  /** Key of the last alert that Discord accepted. */
  lastAlert: string | null;
};

export type Input = {
  state: State;
  /** null when the Hugging Face API failed or did not list n8n. */
  n8nStage: string | null;
  /** null when the readiness endpoint was not called. */
  ready: boolean | null;
  others: { name: string; stage: string }[];
};

export type Alert = { key: string; text: string };
export type Decision = { next: State; restart: boolean; alert: Alert | null };

export const FREE_SLOTS = 3;
const FAILURES_PER_RESTART = 3;
const MAX_RESTARTS = 2;
const STARTING_ALERT = 3;

const STARTING = new Set(["BUILDING", "RUNNING_BUILDING", "APP_STARTING", "RUNNING_APP_STARTING"]);
const RESTARTABLE = new Set(["RUNNING", "RUNTIME_ERROR"]);
// A restart does not fix these, or someone put n8n in this state on purpose.
const LEAVE_ALONE = new Set([
  "PAUSED",
  "STOPPED",
  "SLEEPING",
  "BUILD_ERROR",
  "CONFIG_ERROR",
  "NO_APP_FILE",
  "DELETING",
]);

/** Whether calling the readiness endpoint says anything useful in this stage. */
export function shouldCheck(stage: string | null): boolean {
  return stage === null || !(STARTING.has(stage) || LEAVE_ALONE.has(stage) || stage === "RUNTIME_ERROR");
}

export function slotsUsed(stages: string[]): number {
  return stages.filter((stage) => stage === "RUNNING" || STARTING.has(stage)).length;
}

/** A sleeping Space may be woken only when that cannot cost n8n its slot. */
export function canWake(n8nStage: string | null, used: number): boolean {
  return n8nStage === "RUNNING" && used < FREE_SLOTS;
}

export function decide({ state, n8nStage, ready, others }: Input): Decision {
  const result = (next: Partial<State>, restart: boolean, alert: Alert | null): Decision => ({
    next: { ...state, ...next },
    restart,
    alert: alert?.key === state.lastAlert ? null : alert,
  });
  // Failures already spent on earlier restarts, so the next one needs three more.
  const spent = state.restarts * FAILURES_PER_RESTART;

  if (n8nStage !== null && LEAVE_ALONE.has(n8nStage)) {
    return result({ failures: spent, starting: 0 }, false, {
      key: `stage-${n8nStage}`,
      text: `n8n is ${n8nStage}. It is not restarted automatically in this state.`,
    });
  }

  if (n8nStage !== null && STARTING.has(n8nStage)) {
    const starting = state.starting + 1;
    const alert =
      starting >= STARTING_ALERT
        ? { key: "starting", text: `n8n has been ${n8nStage} for ${starting} checks in a row.` }
        : null;
    return result({ failures: spent, starting }, false, alert);
  }

  if (ready) {
    const alert = state.lastAlert === null ? null : { key: "ok", text: "n8n is ready again." };
    return result({ failures: 0, starting: 0, restarts: 0 }, false, alert);
  }

  const failures = state.failures + 1;
  const counted = { failures, starting: 0 };
  if (failures < spent + FAILURES_PER_RESTART) return result(counted, false, null);

  const down = `n8n failed ${failures} readiness checks in a row.`;
  if (state.restarts >= MAX_RESTARTS) {
    return result(counted, false, {
      key: "gave-up",
      text: `${down} ${MAX_RESTARTS} restarts did not fix it, so it needs a person. Check the Supabase project first.`,
    });
  }
  if (n8nStage === null || !RESTARTABLE.has(n8nStage)) {
    return result(counted, false, {
      key: "unknown-stage",
      text: `${down} Its state on Hugging Face is ${n8nStage ?? "unknown"}, so it was not restarted.`,
    });
  }

  const used = slotsUsed([n8nStage, ...others.map((space) => space.stage)]);
  const sleepers = others.filter((space) => space.stage === "SLEEPING").map((space) => space.name);
  if (used >= FREE_SLOTS && sleepers.length > 0) {
    return result(counted, false, {
      key: "held",
      text: `${down} The restart is held because all ${FREE_SLOTS} slots are in use and a sleeping Space could take n8n's slot: ${sleepers.join(", ")}. Pause it to let the restart go ahead.`,
    });
  }

  const restarts = state.restarts + 1;
  return result({ ...counted, restarts }, true, {
    key: `restart-${restarts}`,
    text: `${down} Restart ${restarts} of ${MAX_RESTARTS}.`,
  });
}
