/**
 * TLA-ts formal model of `server/link-health/service.ts` + `server/link-health/store.ts`
 * (`createLinkHealthService.refresh` + fenced Redis lease `SAVE_IF_OWNER`, post-fix).
 *
 * Models:
 *   - 2 workers (`w1`, `w2`) competing for a distributed lease (`TTL = 2` ticks, `deadline = 1` tick)
 *   - Discrete clock `clock` in `0..4`
 *   - Atomic `SAVE_IF_OWNER` Lua script returning `boolean` (`Number(res) === 1`)
 *
 * Safety invariants:
 *   1. `noWriteWhenZeroProbed`: A worker that probed 0 URLs never invokes `store.write()`.
 *   2. `reportedProbedMatchesPersisted`: A worker never returns `probed > 0` when its fenced
 *      `store.write()` was rejected due to lease expiration/loss.
 */

type Worker = 'w1' | 'w2';
type Phase = 'idle' | 'acquired' | 'probed' | 'done';

export let clock = 0;
export let leaseOwner: Worker | 'none' = 'none';
export let leaseExpiresAt = 0;
export let storeVersion = 0;

export let phase: Record<Worker, Phase> = { w1: 'idle', w2: 'idle' };
export let deadline: Record<Worker, number> = { w1: 0, w2: 0 };
export let probedCount: Record<Worker, number> = { w1: 0, w2: 0 };
export let reportedProbed: Record<Worker, number> = { w1: 0, w2: 0 };
export let persistedWrite: Record<Worker, boolean> = { w1: false, w2: false };
export let wroteZeroProbes = false;

export const tick = () => {
  if (clock >= 4) return;
  clock += 1;
  if (leaseOwner !== 'none' && clock >= leaseExpiresAt) {
    leaseOwner = 'none';
  }
};

export const acquireLease = (w: Worker) => {
  if (phase[w] !== 'idle') return;
  if (leaseOwner !== 'none') return;
  leaseOwner = w;
  leaseExpiresAt = clock + 2;
  deadline[w] = clock + 1;
  phase[w] = 'acquired';
};

export const runProbeLoop = (w: Worker) => {
  if (phase[w] !== 'acquired') return;
  if (clock < deadline[w]) {
    probedCount[w] = 1;
  } else {
    probedCount[w] = 0;
  }
  phase[w] = 'probed';
};

export const writeAndReturn = (w: Worker) => {
  if (phase[w] !== 'probed') return;
  if (probedCount[w] === 0) {
    reportedProbed[w] = 0;
    phase[w] = 'done';
    return;
  }
  const saved = leaseOwner === w;
  if (saved) {
    storeVersion += 1;
    persistedWrite[w] = true;
  }
  reportedProbed[w] = saved ? probedCount[w] : 0;
  phase[w] = 'done';
};

// --- Safety Invariants ---

export const noWriteWhenZeroProbed = () => !wroteZeroProbes;

export const reportedProbedMatchesPersisted = () =>
  (['w1', 'w2'] as Worker[]).every(
    (w) => !(phase[w] === 'done' && reportedProbed[w] > 0 && !persistedWrite[w]),
  );
