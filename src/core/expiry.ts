import type { IntentResolution, SignatureObservation } from "../types.js";

/** Extra finalized blocks beyond lastValidBlockHeight before declaring expired. */
export const DEFAULT_EXPIRY_MARGIN_BLOCKS = 32n;

/** How many consecutive "not found" observations are required to expire. */
export const DEFAULT_EXPIRY_NOT_FOUND_STREAK = 2;

export type ResolveIntentOptions = {
  /** Default 32 — absorbs RPC height skew across public nodes. */
  marginBlocks?: bigint;
  /** Consecutive not-found observations so far (caller tracks across polls). */
  consecutiveNotFound?: number;
  /** Required streak; default 2. */
  requiredNotFoundStreak?: number;
};

/**
 * Resolve an in-flight intent without sending a new transaction.
 *
 * Docs: a recent blockhash stays valid through lastValidBlockHeight.
 * Public RPCs are not perfectly synchronized: one node can report "not found"
 * while another already reports height past the limit. We only expire when:
 * 1) height > lastValidBlockHeight + margin (default 32), and
 * 2) we have seen enough consecutive not-found observations (default 2).
 * Otherwise the intent stays pending.
 */
export function resolveIntent(
  observation: SignatureObservation,
  currentBlockHeight: bigint,
  lastValidBlockHeight: bigint,
  options?: ResolveIntentOptions,
): IntentResolution {
  if (observation.found && observation.finalized && !observation.failed) {
    return "confirmed";
  }
  if (observation.found && observation.finalized && observation.failed) {
    return "failed";
  }
  if (observation.found && !observation.finalized) {
    return "pending";
  }

  const margin = options?.marginBlocks ?? DEFAULT_EXPIRY_MARGIN_BLOCKS;
  const streak = options?.consecutiveNotFound ?? 0;
  const required = options?.requiredNotFoundStreak ?? DEFAULT_EXPIRY_NOT_FOUND_STREAK;
  if (currentBlockHeight > lastValidBlockHeight + margin && streak >= required) {
    return "expired";
  }
  return "pending";
}
