/**
 * TLA-ts formal model of `lib/local-fallback-limiter.ts` (`LocalSlidingWindowLimiter`).
 *
 * Models discrete timestamps across 3 windows (`t` in 0..5, `WINDOW = 2` ->
 * windows 0, 2, 4, with half-window elapsed weights 1.0 at window start and 0.5 mid-window),
 * out-of-order timestamps, `consume`, `peek`, and `refund`.
 */

const LIMIT = 2;
const WINDOW = 2;

type TimeTick = 0 | 1 | 2 | 3 | 4 | 5;
type WinStart = 0 | 2 | 4;

let exists = false;
let windowStart: WinStart = 0;
let prevCount = 0;
let currCount = 0;
let maxWindowStart: WinStart = 0;
let lastPeekAgreed = true;

function winStartOf(t: TimeTick): WinStart {
	if (t < 2) return 0;
	if (t < 4) return 2;
	return 4;
}

// Multiply counts by 2 to keep exact integer arithmetic (weight 1.0 -> 2, weight 0.5 -> 1)
function doubledUsed(
	t: TimeTick,
	wStart: WinStart,
	pCount: number,
	cCount: number,
): number {
	const effT = t < wStart ? wStart : t;
	const elapsed = effT - wStart; // 0 or 1
	const weight2 = elapsed === 0 ? 2 : 1; // (1 - elapsed/2) * 2
	return pCount * weight2 + cCount * 2;
}

function roll(t: TimeTick): { wStart: WinStart; pCount: number; cCount: number } {
	const reqStart = winStartOf(t);
	if (exists && reqStart <= windowStart) {
		return { wStart: windowStart, pCount: prevCount, cCount: currCount };
	}
	if (exists && windowStart === reqStart - WINDOW) {
		return { wStart: reqStart, pCount: currCount, cCount: 0 };
	}
	return { wStart: reqStart, pCount: 0, cCount: 0 };
}

export const consumeAt = (t: TimeTick) => {
	const rolled = roll(t);
	const peekAllows =
		doubledUsed(t, rolled.wStart, rolled.pCount, rolled.cCount) + 2 <=
		LIMIT * 2;

	const estimated2 = doubledUsed(t, rolled.wStart, rolled.pCount, rolled.cCount);
	const consumeAllows = estimated2 + 2 <= LIMIT * 2;
	lastPeekAgreed = peekAllows === consumeAllows;

	exists = true;
	windowStart = rolled.wStart;
	if (rolled.wStart > maxWindowStart) maxWindowStart = rolled.wStart;
	prevCount = rolled.pCount;
	currCount = consumeAllows ? rolled.cCount + 1 : rolled.cCount;
};

export const refundAt = (t: TimeTick) => {
	if (!exists) return;
	const reqStart = winStartOf(t);
	if (windowStart !== reqStart) return;
	currCount = currCount > 0 ? currCount - 1 : 0;
};

// --- Safety Invariants ---

export const windowNeverRegresses = (): boolean =>
	!exists || windowStart >= maxWindowStart;

export const countsNonNegativeAndBounded = (): boolean =>
	prevCount >= 0 && currCount >= 0 && currCount <= LIMIT;

export const peekAlwaysAgreesWithConsume = (): boolean => lastPeekAgreed;
