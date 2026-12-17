/**
 * What every actor of the demo shares, in both processes: Restate retries a failed attempt soon and often (from 200 ms,
 * at most every 2 s), so that a crashed agent, or the board after its process restarts, is back within seconds.
 */
export const options = { retryPolicy: { initialInterval: 200, maxInterval: 2_000 } };
