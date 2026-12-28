/**
 * Formal model of `lib/ban-store.ts` (`addBanEntry` + `removeBanEntry`) — POST-FIX.
 *
 * POST-FIX guarantee:
 *   `addBanEntry` runs `ZADD + SET meta + ZREMRANGEBYSCORE` inside a single atomic Redis
 *   `MULTI/EXEC` transaction (`redis.multi()...exec()`), and `removeBanEntry` runs
 *   `ZREM + DEL meta + ZREMRANGEBYSCORE` inside a single atomic Redis `MULTI/EXEC`
 *   transaction. Concurrent add/remove calls serialize atomically on Redis so sorted-set
 *   membership and metadata never diverge.
 *
 * Invariant:
 *   - BanAndMetadataConsistent: In every reachable state, `zsetVal === metaVal`.
 */

type Val = 'none' | 'v1' | 'v2';

export let zsetVal: Val = 'none';
export let metaVal: Val = 'none';

export let add1Done = false;
export let add2Done = false;
export let remDone = false;

export function execAdd1Tx() {
  if (add1Done) return;
  zsetVal = 'v1';
  metaVal = 'v1';
  add1Done = true;
}

export function execAdd2Tx() {
  if (add2Done) return;
  zsetVal = 'v2';
  metaVal = 'v2';
  add2Done = true;
}

export function execRemTx() {
  if (remDone) return;
  zsetVal = 'none';
  metaVal = 'none';
  remDone = true;
}

export const invariant = () => zsetVal === metaVal;
