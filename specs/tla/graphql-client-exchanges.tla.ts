/**
 * Formal model of the server-side singleton Hasura urql Client in `server/utils/graphql.ts` — POST-FIX.
 *
 * POST-FIX guarantees:
 *   `getGraphQLClient()` configures `requestPolicy: "network-only"` with
 *   `exchanges: [fetchExchange]` (no `cacheExchange`).
 *   Queries execute directly against Hasura without accumulating entries in an unbounded
 *   in-memory `Map`, and mutations never trigger `cacheExchange` typename invalidations or
 *   phantom `reexecuteOperation` dispatches.
 *
 * Invariants:
 *   - NoUnboundedCacheAccumulation: A `network-only` server GraphQL client stores 0 entries
 *     in an unbounded in-memory cache (`cacheEntries === 0`).
 *   - NoPhantomReexecutions: Mutations never trigger `cacheExchange` re-executions
 *     (`phantomReexecutions === 0`).
 */

export let queriesIssued = 0;
export let maxQueries = 3;
export let cacheEntries = 0;
export let phantomReexecutions = 0;
export let mutationRan = false;

export function executeUniqueQuery() {
  if (queriesIssued >= maxQueries) return;
  queriesIssued += 1;
  // POST-FIX: `exchanges: [fetchExchange]` does not populate an unbounded in-memory cache.
}

export function executeMutation() {
  if (mutationRan || queriesIssued === 0) return;
  mutationRan = true;
  // POST-FIX: no `cacheExchange` means 0 typename-invalidation re-executions.
}

export const invariant = () => cacheEntries === 0 && phantomReexecutions === 0;
