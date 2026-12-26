/**
 * Formal model of concurrent `DELETE /api/links/delete` and `PATCH /api/links/update`
 * TOCTOU handling in `server/api/links/{delete.delete.ts,update.patch.ts}` — POST-FIX.
 *
 * Post-fix:
 *   - Genuine DB errors (`deleteError` / `updateError`) still return HTTP 500.
 *   - A `null` `delete_short_links_by_pk` / `update_short_links_by_pk` result with `error === null`
 *     means the row was concurrently deleted between `GET_SHORT_LINK_BY_ID` and the mutation:
 *     the handler invalidates the redirect cache for `existing` and returns HTTP 404 Not Found.
 *
 * Safety invariants:
 *   - NoSpurious500OnConcurrentDelete: Neither request returns HTTP 500 when the DB is healthy.
 *   - CacheCleanWhenRowDeleted: Once both requests finish after deletion, the redirect cache is not stale.
 */

export let rowExists = true;
export let cacheStale = true;
export let dbHealthy = true;

export let reqA: 'idle' | 'read_ok' | 'done_200' | 'done_404' | 'done_500' = 'idle';
export let reqB: 'idle' | 'read_ok' | 'done_200' | 'done_404' | 'done_500' = 'idle';
export let reqBKind: 'delete' | 'update' = 'delete';

export function reqARead() {
  if (reqA !== 'idle') return;
  if (!rowExists) {
    reqA = 'done_404';
    return;
  }
  reqA = 'read_ok';
}

export function reqADelete() {
  if (reqA !== 'read_ok') return;
  if (rowExists) {
    rowExists = false;
    cacheStale = false;
    reqA = 'done_200';
  } else {
    // Post-fix: row concurrently deleted -> invalidate cache + return 404
    cacheStale = false;
    reqA = 'done_404';
  }
}

export function reqBChooseUpdate() {
  if (reqB !== 'idle' || reqBKind === 'update') return;
  reqBKind = 'update';
}

export function reqBRead() {
  if (reqB !== 'idle') return;
  if (!rowExists) {
    reqB = 'done_404';
    return;
  }
  reqB = 'read_ok';
}

export function reqBMutate() {
  if (reqB !== 'read_ok') return;
  if (rowExists) {
    if (reqBKind === 'delete') {
      rowExists = false;
    }
    cacheStale = false;
    reqB = 'done_200';
  } else {
    // Post-fix: row concurrently deleted -> invalidate cache + return 404
    cacheStale = false;
    reqB = 'done_404';
  }
}

export const invariant = () => {
  const noSpurious500 = !dbHealthy || (reqA !== 'done_500' && reqB !== 'done_500');
  const bothDone =
    (reqA === 'done_200' || reqA === 'done_404' || reqA === 'done_500') &&
    (reqB === 'done_200' || reqB === 'done_404' || reqB === 'done_500');
  const cacheClean = !bothDone || rowExists || !cacheStale;
  return noSpurious500 && cacheClean;
};
