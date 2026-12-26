/**
 * TLA-ts formal model of the fixed `server/analytics/click-buffer.ts` (`ClickAnalyticsBuffer`).
 *
 * Models bounded queue (`MAX_BUFFER = 3`, `BATCH_SIZE = 2`), deferred flush timer,
 * `flush()` split at `await persistBatch(batch)`, and monotonic generation-tracked `clear()`
 * (represented exactly without wraparound as `workerCleared[w]`, set when `clear()` advances
 * `this.generation` while worker `w` is in flight).
 *
 * All 4 invariants are UNCHANGED from the pre-fix model.
 */

type WorkerId = "w1" | "w2";
type WorkerState = "idle" | "persisting";

const MAX_BUFFER = 3;
const BATCH_SIZE = 2;

let queueLen = 0;
let timerArmed = false;
let flushingFlag = false;
let workers: Record<WorkerId, WorkerState> = { w1: "idle", w2: "idle" };
let workerCleared: Record<WorkerId, boolean> = { w1: false, w2: false };

function activeFlushCount(): number {
	return (workers.w1 === "persisting" ? 1 : 0) + (workers.w2 === "persisting" ? 1 : 0);
}

function tryStartFlush(w: WorkerId): boolean {
	if (flushingFlag || queueLen === 0 || workers[w] !== "idle") return false;
	flushingFlag = true;
	timerArmed = false;
	const take = queueLen < BATCH_SIZE ? queueLen : BATCH_SIZE;
	queueLen -= take;
	workers[w] = "persisting";
	workerCleared[w] = false;
	return true;
}

export const enqueue = (w: WorkerId) => {
	if (queueLen >= MAX_BUFFER) return;
	queueLen += 1;
	if (queueLen >= BATCH_SIZE) {
		tryStartFlush(w);
	} else {
		if (!timerArmed) {
			timerArmed = true;
		}
	}
};

export const timerFire = (w: WorkerId) => {
	if (!timerArmed) return;
	timerArmed = false;
	tryStartFlush(w);
};

export const manualFlush = (w: WorkerId) => {
	if (!tryStartFlush(w)) return;
};

export const persistBatchSuccess = (w: WorkerId) => {
	if (workers[w] !== "persisting") return;
	if (workerCleared[w]) {
		// Buffer was cleared mid-flush -> break to finally
		workers[w] = "idle";
		workerCleared[w] = false;
		flushingFlag = false;
		if (queueLen > 0 && !timerArmed) {
			timerArmed = true;
		}
		return;
	}
	if (queueLen > 0) {
		const take = queueLen < BATCH_SIZE ? queueLen : BATCH_SIZE;
		queueLen -= take;
	} else {
		workers[w] = "idle";
		workerCleared[w] = false;
		flushingFlag = false;
		if (queueLen > 0 && !timerArmed) {
			timerArmed = true;
		}
	}
};

export const persistBatchError = (w: WorkerId) => {
	if (workers[w] !== "persisting") return;
	workers[w] = "idle";
	workerCleared[w] = false;
	flushingFlag = false;
	if (queueLen > 0 && !timerArmed) {
		timerArmed = true;
	}
};

export const clearBuffer = () => {
	if (queueLen === 0 && !timerArmed && activeFlushCount() === 0) return;
	queueLen = 0;
	timerArmed = false;
	// Does NOT reset `flushingFlag`; advances `this.generation`, marking any active flush stale
	if (workers.w1 === "persisting") workerCleared.w1 = true;
	if (workers.w2 === "persisting") workerCleared.w2 = true;
};

// --- Safety Invariants (IDENTICAL to pre-fix model!) ---

export const queueWithinBounds = (): boolean =>
	queueLen >= 0 && queueLen <= MAX_BUFFER;

export const singleActiveFlush = (): boolean => activeFlushCount() <= 1;

export const flagReflectsActiveFlush = (): boolean =>
	activeFlushCount() === 0 || flushingFlag;

export const noStrandedClicks = (): boolean =>
	queueLen === 0 || activeFlushCount() > 0 || timerArmed;
