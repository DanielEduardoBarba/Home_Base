/** Round limits shared by the engine and settings. Kept out of engine.ts so settings can load without a cycle. */

export const DEFAULT_MAX_ROUNDS = 3;
export const MIN_ROUNDS = 1;
export const MAX_ROUNDS = 5;

export function clampMaxRounds(n: unknown): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return DEFAULT_MAX_ROUNDS;
  return Math.min(MAX_ROUNDS, Math.max(MIN_ROUNDS, Math.floor(v)));
}
