import { memoFor } from "../csv.js";
import type { NormalizedTx, PayoutRow } from "../types.js";

/** True when the payer's balance for `mint` decreased in this transaction. */
export function payerDebitedMint(
  tx: NormalizedTx,
  payer: string,
  mint: string,
): boolean {
  return tx.tokenDeltas.some(
    (delta) => delta.owner === payer && delta.mint === mint && delta.delta < 0n,
  );
}

/**
 * Finalized payment from `payer` carrying `memo` (and a debit on `mint`).
 * Used by send for journal-less idempotency and by audit matching.
 */
export function findPayerMemoPayment(
  transactions: NormalizedTx[],
  memo: string,
  payer: string,
  mint: string,
): NormalizedTx | undefined {
  return transactions.find(
    (tx) =>
      tx.finalized &&
      !tx.failed &&
      tx.memos.includes(memo) &&
      payerDebitedMint(tx, payer, mint),
  );
}

/** Index finalized payer+memo payments for a send round (one history load). */
export function indexPayerMemoPayments(
  transactions: NormalizedTx[],
  rows: PayoutRow[],
  payer: string,
): Map<string, NormalizedTx> {
  const index = new Map<string, NormalizedTx>();
  for (const row of rows) {
    const memo = memoFor(row);
    if (index.has(memo)) continue;
    const hit = findPayerMemoPayment(transactions, memo, payer, row.mint);
    if (hit) {
      index.set(memo, hit);
    }
  }
  return index;
}
