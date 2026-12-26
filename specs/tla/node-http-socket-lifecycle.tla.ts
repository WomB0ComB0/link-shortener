/**
 * Formal model of Node `http.request` / `https.request` socket & response teardown in:
 *   - `server/link-health/transport.ts` (`requestPinned`)
 *   - `server/security/ssl-checker.ts` (`checkSsl`)
 *   - `server/security/redirect-checker.ts` (`probeSingleHop`)
 *
 * POST-FIX guarantees:
 *   1. `req.once('upgrade', (res, socket) => { res.on('error', noop); res.destroy(); socket.destroy(); fail(...); })`
 *      tears down any unsolicited HTTP `101 Switching Protocols` socket and immediately
 *      settles the wrapper Promise with an error.
 *   2. `res.on('error', () => undefined)` is attached before `res.destroy()` / `req.destroy()`
 *      so a peer TCP RST or parse error during teardown never emits an unhandled `'error'` event.
 *   3. A `settled` guard prevents double resolution/rejection across `response`, `upgrade`,
 *      `timeout`, and `error` events.
 *
 * Invariants:
 *   - NoLeakedUpgradeSocket: Once an upgrade event completes handling, the socket is closed
 *     and the Promise is settled.
 *   - NoUnhandledResponseError: Teardown never leaves an unhandled `res` error event.
 *   - SingleSettlement: Settlement runs at most once (`settlementCount <= 1`).
 */

export let phase: 'sending' | 'responded' | 'upgraded' | 'errored' | 'done' = 'sending';
export let socketOpen = true;
export let promiseSettled = false;
export let settlementCount = 0;
export let resHasErrorListener = false;
export let unhandledResError = false;
export let leakedUpgradeSocket = false;

export function receiveResponseHeaders() {
  if (phase !== 'sending') return;
  // POST-FIX: attach `res.on('error', noop)` before destroying res/req.
  resHasErrorListener = true;
  socketOpen = false;
  if (!promiseSettled) {
    promiseSettled = true;
    settlementCount += 1;
  }
  phase = 'responded';
}

export function resEmitsErrorDuringTeardown() {
  if (phase !== 'responded' && phase !== 'upgraded') return;
  if (!resHasErrorListener) {
    unhandledResError = true;
  }
  phase = 'done';
}

export function receiveUnsolicitedUpgrade101() {
  if (phase !== 'sending') return;
  // POST-FIX: `req.once('upgrade', ...)` attaches res error listener, destroys res + socket, and rejects.
  resHasErrorListener = true;
  socketOpen = false;
  if (!promiseSettled) {
    promiseSettled = true;
    settlementCount += 1;
  }
  phase = 'upgraded';
  if (socketOpen || !promiseSettled) {
    leakedUpgradeSocket = true;
  }
}

export function reqEmitsErrorAfterSettlement() {
  if (phase !== 'responded' && phase !== 'upgraded') return;
  // POST-FIX: `settled` guard makes subsequent req 'error' events no-ops.
  if (!promiseSettled) {
    promiseSettled = true;
    settlementCount += 1;
  }
  phase = 'done';
}

export function reqFailsBeforeResponse() {
  if (phase !== 'sending') return;
  socketOpen = false;
  if (!promiseSettled) {
    promiseSettled = true;
    settlementCount += 1;
  }
  phase = 'errored';
}

export const invariant = () =>
  !unhandledResError && !leakedUpgradeSocket && settlementCount <= 1;
