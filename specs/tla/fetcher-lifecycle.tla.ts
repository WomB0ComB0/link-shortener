/**
 * Formal model of `lib/fetcher.ts` (`fetcher`) — POST-FIX.
 *
 * Models a single `fetcher()` execution with `retries = 1` and an `onError` callback
 * across all failure modes:
 *   1. Non-retryable 4xx / ValidationError
 *   2. Retryable 5xx that succeeds on retry or exhausts retries
 *   3. Response whose headers arrive within `timeout` but whose body stream stalls past `timeout`
 *
 * Post-fix guarantees:
 *   - `withTimeout` wraps the entire per-attempt execution (headers + body read), converting
 *     stalled response bodies into retryable timeout `FetcherError`s rather than hanging forever.
 *   - `onError` is invoked ONLY in the outer `Effect.catch` once retries are exhausted:
 *     - Terminal success => `onErrorCount === 0` (even if attempt 1 failed and retry succeeded).
 *     - Terminal failure => `onErrorCount === 1` (never double-fired on 4xx or ValidationError).
 */

export let phase:
  | 'idle'
  | 'headers_received'
  | 'reading_body'
  | 'attempt_failed'
  | 'outer_catch'
  | 'succeeded'
  | 'failed'
  | 'hung' = 'idle';

export let attempt = 0;
export let maxAttempts = 2; // retries = 1 -> up to 2 attempts
export let retryable = false;
export let onErrorCount = 0;

export function startAttempt() {
  if (phase !== 'idle') return;
  attempt += 1;
  phase = 'headers_received';
}

export function receive4xx() {
  if (phase !== 'headers_received') return;
  // Post-fix: no per-attempt onError; Effect.fail propagates to retry / outer Effect.catch.
  retryable = false;
  phase = 'attempt_failed';
}

export function receive5xx() {
  if (phase !== 'headers_received') return;
  retryable = true;
  phase = 'attempt_failed';
}

export function receive200Headers() {
  if (phase !== 'headers_received') return;
  phase = 'reading_body';
}

export function bodyReadSuccess() {
  if (phase !== 'reading_body') return;
  phase = 'succeeded';
}

export function bodyReadValidationError() {
  if (phase !== 'reading_body') return;
  // Post-fix: validateResponse fails without calling onError directly.
  retryable = false;
  phase = 'attempt_failed';
}

export function bodyReadStallsPastTimeout() {
  if (phase !== 'reading_body') return;
  // Post-fix: withTimeout wraps both client.execute(req) AND response.text/json,
  // failing the attempt with a retryable FetcherError("Request timed out").
  retryable = true;
  phase = 'attempt_failed';
}

export function decideRetryOrCatch() {
  if (phase !== 'attempt_failed') return;
  if (retryable && attempt < maxAttempts) {
    phase = 'idle';
  } else {
    phase = 'outer_catch';
  }
}

export function runOuterCatch() {
  if (phase !== 'outer_catch') return;
  // Post-fix: single terminal onError invocation after retries finish.
  onErrorCount += 1;
  phase = 'failed';
}

export const invariant = () => {
  if (phase === 'hung') return false;
  if (phase === 'succeeded') return onErrorCount === 0;
  if (phase === 'failed') return onErrorCount === 1;
  return true;
};
