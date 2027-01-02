import { canWake, decide, FREE_SLOTS, shouldCheck, slotsUsed } from "./decide";
import * as io from "./io";
import type { Deps, Env, Space } from "./io";

const FAILED_PINGS_ALERT = 2;

const live: Deps = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

async function checkN8n(env: Env, spaces: Space[] | null, n8nStage: string | null, deps: Deps): Promise<void> {
  // Anything but an exact "false" is a dry run, so a typo cannot turn restarts on.
  const dryRun = env.DRY_RUN !== "false";
  if (dryRun) await io.logTokenScope(env, deps);
  if (n8nStage === "SLEEPING") await io.ping(io.N8N, n8nStage, deps);

  const state = await io.loadState(env.STATE);
  const ready = shouldCheck(n8nStage) ? await io.checkReady(env.N8N_READINESS_URL, deps) : null;
  const others = (spaces ?? []).filter((space) => space.name !== io.N8N);
  const { next, restart, alert } = decide({ state, n8nStage, ready, others });
  console.log(`n8n stage ${n8nStage}, ready ${ready}, ${JSON.stringify(next)}, restart ${restart}, dry run ${dryRun}`);

  // Saved before the restart, so a crash cannot cause a second one.
  await io.saveState(env.STATE, next);
  let text = alert?.text ?? "";
  if (restart) text += dryRun ? " Not requested." : ` ${await io.restartN8n(env, deps)}`;
  if (!alert) return;

  const sent = await io.sendDiscord(env, dryRun ? `[Dry run] ${text}` : text, deps);
  if (!sent) return;
  // KV accepts one write per second to the same key.
  await deps.sleep(1_500);
  await io.saveState(env.STATE, { ...next, lastAlert: alert.key });
}

async function keepAwake(env: Env, spaces: Space[] | null, n8nStage: string | null, deps: Deps): Promise<void> {
  if (!spaces) {
    console.warn("Pings skipped: the Space states are unknown");
    return;
  }
  const pings = await io.loadPings(env.STATE);
  const before = JSON.stringify(pings);
  let used = slotsUsed(spaces.map((space) => space.stage));

  for (const name of JSON.parse(env.KEEP_AWAKE) as string[]) {
    const stage = spaces.find((space) => space.name === name)?.stage;
    let problem: string | null;
    if (stage === "RUNNING") {
      problem = await io.ping(name, stage, deps);
    } else if (stage === "SLEEPING" && canWake(n8nStage, used)) {
      used++;
      problem = await io.ping(name, stage, deps);
    } else {
      console.log(`Ping ${name} skipped: stage ${stage}, ${used} slots used`);
      // Any other stage is a pause, a build or a broken build, which a call cannot change.
      if (stage !== "SLEEPING") continue;
      problem = `not called, n8n is ${n8nStage} and ${used} of ${FREE_SLOTS} slots are in use`;
    }

    const { failures, alerted } = pings[name] ?? { failures: 0, alerted: false };
    if (problem === null) {
      // The record is kept until Discord accepts the recovery message.
      if (!alerted || (await io.sendDiscord(env, `${name} answers again.`, deps))) delete pings[name];
      continue;
    }
    const failed = failures + 1;
    const text = `${name} failed ${failed} calls in a row. Hugging Face reports it as ${stage}. Last answer: ${problem}`;
    const told = alerted || (failed >= FAILED_PINGS_ALERT && (await io.sendDiscord(env, text, deps)));
    pings[name] = { failures: failed, alerted: told };
  }

  if (JSON.stringify(pings) !== before) await io.savePings(env.STATE, pings);
}

export async function runOnce(env: Env, scheduledTime: number, deps: Deps = live): Promise<void> {
  const spaces = await io.listStages(env, deps);
  const n8nStage = spaces?.find((space) => space.name === io.N8N)?.stage ?? null;
  try {
    await checkN8n(env, spaces, n8nStage, deps);
  } finally {
    // The pings still run when the check throws, for example during a KV outage.
    const hour = new Date(scheduledTime).getUTCHours();
    if (hour % Number(env.PING_EVERY_HOURS) === 0) await keepAwake(env, spaces, n8nStage, deps);
  }
}

export default {
  async scheduled(controller, env) {
    await runOnce(env, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;
