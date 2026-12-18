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

export const DEFAULT_SEND_HISTORY_CAP = 5000;

export type SignaturePageItem = {
  signature: string;
  confirmationStatus?: string | null;
  err: unknown;
  slot: bigint;
  blockTime?: number | null;
};

export type HistoryScanResult = {
  transactions: NormalizedTx[];
  found: Map<string, NormalizedTx>;
  signaturesSeen: number;
  exhausted: boolean;
  hitCap: boolean;
  unread: number;
};

export type HistoryLoader = {
  loadPage: (
    before: string | undefined,
    limit: number,
  ) => Promise<SignaturePageItem[]>;
  loadTx: (item: SignaturePageItem) => Promise<NormalizedTx>;
};

export function sendHistoryCap(): number {
  const raw = process.env.SOLANA_PAYOUT_SEND_HISTORY_CAP;
  if (raw === undefined || raw === "") {
    return DEFAULT_SEND_HISTORY_CAP;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error("SOLANA_PAYOUT_SEND_HISTORY_CAP deve ser inteiro >= 1");
  }
  return value;
}

/**
 * Paginate payer history until every needed memo is found, the history ends,
 * or `cap` signatures have been examined. Never treats "unseen" as unpaid.
 */
export async function scanHistoryForMemoPayments(
  loader: HistoryLoader,
  rows: PayoutRow[],
  payer: string,
  cap: number,
): Promise<HistoryScanResult> {
  const needed = new Set(rows.map((row) => memoFor(row)));
  const transactions: NormalizedTx[] = [];
  let signaturesSeen = 0;
  let exhausted = false;
  let unread = 0;
  let before: string | undefined;

  while (signaturesSeen < cap) {
    const pageLimit = Math.min(1000, cap - signaturesSeen);
    const page = await loader.loadPage(before, pageLimit);
    if (page.length === 0) {
      exhausted = true;
      break;
    }
    for (const item of page) {
      const tx = await loader.loadTx(item);
      transactions.push(tx);
      if (tx.unavailable) {
        unread += 1;
      }
      signaturesSeen += 1;
      const found = indexPayerMemoPayments(transactions, rows, payer);
      if ([...needed].every((memo) => found.has(memo))) {
        return {
          transactions,
          found,
          signaturesSeen,
          exhausted: false,
          hitCap: false,
          unread,
        };
      }
      if (signaturesSeen >= cap) {
        break;
      }
    }
    before = page[page.length - 1]?.signature;
    if (page.length < pageLimit) {
      exhausted = true;
      break;
    }
  }

  const found = indexPayerMemoPayments(transactions, rows, payer);
  const allFound = [...needed].every((memo) => found.has(memo));
  const hitCap = !exhausted && !allFound && signaturesSeen >= cap;
  return { transactions, found, signaturesSeen, exhausted, hitCap, unread };
}

/**
 * Memos we cannot prove unpaid: cap hid older history, or a signature body
 * could not be loaded. Lack of visibility is never treated as unpaid.
 */
export function unprovenMemos(
  scan: HistoryScanResult,
  rows: PayoutRow[],
): string[] {
  const missing = rows
    .map((row) => memoFor(row))
    .filter((memo) => !scan.found.has(memo));
  if (missing.length === 0) {
    return [];
  }
  if (scan.hitCap || scan.unread > 0) {
    return missing;
  }
  return [];
}

export function historyCapRefusalMessage(
  unproven: string[],
  cap: number,
  signaturesSeen: number,
): string {
  return historyVisibilityRefusalMessage(unproven, {
    cap,
    signaturesSeen,
    hitCap: true,
    unread: 0,
  });
}

export function historyVisibilityRefusalMessage(
  unproven: string[],
  scan: Pick<HistoryScanResult, "hitCap" | "unread" | "signaturesSeen"> & {
    cap: number;
  },
): string {
  const reasons: string[] = [];
  if (scan.hitCap) {
    reasons.push(
      `teto de histórico SOLANA_PAYOUT_SEND_HISTORY_CAP=${scan.cap} atingido após ${scan.signaturesSeen} assinaturas`,
    );
  }
  if (scan.unread > 0) {
    reasons.push(
      `${scan.unread} transação(ões) do histórico não puderam ser lidas`,
    );
  }
  const why = reasons.join("; ") || "visibilidade incompleta do histórico";
  return (
    `send recusado: ${why}; não foi possível provar que estas linhas não foram pagas: ` +
    `${unproven.join(", ")}. ` +
    `Aumente o teto (ex.: SOLANA_PAYOUT_SEND_HISTORY_CAP=10000) e rode de novo. ` +
    `Nenhuma linha não comprovada foi enviada.`
  );
}

/** Throws if any row cannot be proven unpaid. Returns on-chain hits otherwise. */
export function planJournalLessSend(
  scan: HistoryScanResult,
  rows: PayoutRow[],
  cap: number,
): Map<string, NormalizedTx> {
  const unproven = unprovenMemos(scan, rows);
  if (unproven.length > 0) {
    throw new Error(
      historyVisibilityRefusalMessage(unproven, {
        cap,
        signaturesSeen: scan.signaturesSeen,
        hitCap: scan.hitCap,
        unread: scan.unread,
      }),
    );
  }
  return scan.found;
}
