/**
 * Formal model of concurrent OG image rendering & LRU caching in `server/og/render.ts`
 * (`renderCardCached` + `clearOgRenderCache`) — POST-FIX.
 *
 * POST-FIX guarantees:
 *   1. Single-flight `inflightRenders` map coalesces concurrent requests for the same cold
 *      key onto a single `satori` + `Resvg` render within a cache generation.
 *   2. Monotonic `cacheGeneration` ensures a detached render started before
 *      `clearOgRenderCache()` never writes stale bytes back into `renderCache` when it
 *      later resolves (even concurrently with a post-clear fresh render).
 *   3. LRU eviction checks `!renderCache.has(key) && renderCache.size >= MAX_RENDER_CACHE`
 *      so overwriting an existing key never evicts an unrelated entry.
 *
 * Invariants:
 *   - SingleFlightPerGeneration: Concurrent requests for the same key within a generation
 *     execute at most 1 render (`rendersInCurrentGen <= 1`).
 *   - NoStaleWriteAfterClear: A detached pre-clear render never writes stale bytes into
 *     `renderCache` (`!staleWriteAfterClear`).
 */

export let reqA: 'idle' | 'waiting' | 'done' = 'idle';
export let reqB: 'idle' | 'waiting' | 'done' = 'idle';
export let inFlight = false;
export let inFlightGen = 0;
export let detachedStaleInFlight = false;
export let detachedStaleGen = 0;
export let cacheGen = 0;
export let cacheState: 'empty' | 'stale' | 'fresh' = 'empty';
export let cleared = false;
export let rendersInCurrentGen = 0;
export let staleWriteAfterClear = false;

export function reqAStart() {
  if (reqA !== 'idle') return;
  if (cacheState === 'fresh') {
    reqA = 'done';
    return;
  }
  if (!inFlight) {
    inFlight = true;
    inFlightGen = cacheGen;
    rendersInCurrentGen += 1;
  }
  reqA = 'waiting';
}

export function reqBStart() {
  if (reqB !== 'idle') return;
  if (cacheState === 'fresh') {
    reqB = 'done';
    return;
  }
  // POST-FIX: joins `inflightRenders.get(key)` instead of launching a second render.
  if (!inFlight) {
    inFlight = true;
    inFlightGen = cacheGen;
    rendersInCurrentGen += 1;
  }
  reqB = 'waiting';
}

export function clearCache() {
  if (cleared || !inFlight) return;
  cleared = true;
  // Detach active in-flight render from `inflightRenders`, bump `cacheGeneration`, clear cache.
  detachedStaleInFlight = true;
  detachedStaleGen = inFlightGen;
  inFlight = false;
  cacheGen += 1;
  rendersInCurrentGen = 0;
  cacheState = 'empty';
}

export function sharedRenderCompletes() {
  if (!inFlight) return;
  inFlight = false;
  if (inFlightGen === cacheGen) {
    cacheState = 'fresh';
  }
  if (reqA === 'waiting') reqA = 'done';
  if (reqB === 'waiting') reqB = 'done';
}

export function detachedStaleRenderCompletes() {
  if (!detachedStaleInFlight) return;
  detachedStaleInFlight = false;
  // POST-FIX: checks `detachedStaleGen === cacheGen` before touching `renderCache`.
  if (detachedStaleGen === cacheGen) {
    staleWriteAfterClear = true;
    cacheState = 'stale';
  }
  if (reqA === 'waiting' && !inFlight) reqA = 'done';
}

export const invariant = () => rendersInCurrentGen <= 1 && !staleWriteAfterClear;
