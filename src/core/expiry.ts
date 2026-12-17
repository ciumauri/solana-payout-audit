import type { IntentResolution, SignatureObservation } from "../types.js";

/**
 * Resolve an in-flight intent without sending a new transaction.
 * Docs: a recent blockhash stays valid through lastValidBlockHeight;
 * once getBlockHeight() > lastValidBlockHeight the transaction is expired.
 */
export function resolveIntent(
  observation: SignatureObservation,
  currentBlockHeight: bigint,
  lastValidBlockHeight: bigint,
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
  if (currentBlockHeight > lastValidBlockHeight) {
    return "expired";
  }
  return "pending";
}
