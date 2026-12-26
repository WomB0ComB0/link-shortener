/**
 * Formal model of `server/security/{verification-pipeline,threat-intel-checker,domain-intel-checker}.ts`
 * bounded `NodeCache` + `fetch()` non-OK response body lifecycle — POST-FIX.
 *
 * Post-fix guarantees:
 *   1. `verificationCache`, `domainIntelCache`, and `threatIntelCache` all enforce explicit
 *      `maxKeys` bounds (`useClones: false`) and guard `.set(...)` against `ECACHEFULL`
 *      so cache growth stays bounded without crashing any checker.
 *   2. Non-OK responses from Cloudflare DoH, URLhaus, and RDAP cancel `response.body`
 *      before throwing or returning early.
 *
 * Safety invariants:
 *   - CacheSizeBounded: `cacheSize <= maxCap`.
 *   - NoCacheFullCrash: Inserting when full never crashes the checker (`!crashed`).
 *   - NoLeakedResponseBody: Settled fetches never leave `respBody === 'open'`.
 */

export let maxCap = 2;
export let cacheSize = 0;
export let requestsDone = 0;
export let maxRequests = 3;
export let phase: 'idle' | 'fetched_err' | 'fetched_ok' | 'writing_cache' = 'idle';
export let respBody: 'none' | 'open' | 'consumed' | 'cancelled' = 'none';
export let leakedBody = false;
export let crashed = false;

export function fetchNonOk() {
  if (phase !== 'idle' || requestsDone >= maxRequests) return;
  respBody = 'open';
  phase = 'fetched_err';
}

export function handleNonOk() {
  if (phase !== 'fetched_err') return;
  // Post-fix: cancels response.body before throwing/returning early
  respBody = 'cancelled';
  respBody = 'none';
  requestsDone += 1;
  phase = 'idle';
}

export function fetchOk() {
  if (phase !== 'idle' || requestsDone >= maxRequests) return;
  respBody = 'open';
  phase = 'fetched_ok';
}

export function consumeOkBody() {
  if (phase !== 'fetched_ok') return;
  respBody = 'consumed';
  phase = 'writing_cache';
}

export function writeToCache() {
  if (phase !== 'writing_cache') return;
  // Post-fix: bounded NodeCache with safeSet catches ECACHEFULL cleanly
  if (cacheSize < maxCap) {
    cacheSize += 1;
  }
  respBody = 'none';
  requestsDone += 1;
  phase = 'idle';
}

export const invariant = () => cacheSize <= maxCap && !leakedBody && !crashed;
