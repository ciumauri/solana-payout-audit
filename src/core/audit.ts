import { memoFor } from "../csv.js";
import type {
  AuditReport,
  ExtraTransfer,
  NormalizedTx,
  PayoutRow,
  RowAudit,
  TokenDelta,
} from "../types.js";
import { payerDebitedMint } from "./onchain.js";

function matchingMemos(tx: NormalizedTx, memo: string): boolean {
  return tx.memos.includes(memo);
}

function creditForOwnerMint(
  deltas: TokenDelta[],
  owner: string,
  mint: string,
): bigint | null {
  const hits = deltas.filter((delta) => delta.owner === owner && delta.mint === mint);
  if (hits.length === 0) {
    return null;
  }
  return hits.reduce((sum, delta) => sum + delta.delta, 0n);
}

function positiveCredits(deltas: TokenDelta[]): TokenDelta[] {
  return deltas.filter((delta) => delta.delta > 0n);
}

/** Row match: memo + payer debit on the row mint. */
function matchesRow(tx: NormalizedTx, row: PayoutRow, payer: string, memo: string): boolean {
  return matchingMemos(tx, memo) && payerDebitedMint(tx, payer, row.mint);
}

function classifyPaidTx(row: PayoutRow, tx: NormalizedTx): RowAudit {
  const expectedAmount = row.amountBaseUnits.toString();
  const mintCredits = tx.tokenDeltas.filter(
    (delta) => delta.mint === row.mint && delta.delta > 0n,
  );
  const anyCredits = positiveCredits(tx.tokenDeltas);

  if (mintCredits.length === 0) {
    const otherMint = anyCredits[0];
    if (otherMint && otherMint.mint !== row.mint) {
      return {
        runId: row.runId,
        rowId: row.rowId,
        status: "wrong_mint",
        signatures: [tx.signature],
        expectedAmount,
        observedAmount: otherMint.delta.toString(),
        expectedRecipient: row.recipient,
        observedRecipient: otherMint.owner,
        expectedMint: row.mint,
        observedMint: otherMint.mint,
      };
    }
  }

  const recipientCredit = creditForOwnerMint(tx.tokenDeltas, row.recipient, row.mint);
  if (recipientCredit === null) {
    const otherOwner = mintCredits[0] ?? anyCredits[0];
    return {
      runId: row.runId,
      rowId: row.rowId,
      status: "wrong_recipient",
      signatures: [tx.signature],
      expectedAmount,
      observedAmount: otherOwner ? otherOwner.delta.toString() : null,
      expectedRecipient: row.recipient,
      observedRecipient: otherOwner?.owner ?? null,
      expectedMint: row.mint,
      observedMint: otherOwner?.mint ?? null,
    };
  }

  if (recipientCredit !== row.amountBaseUnits) {
    return {
      runId: row.runId,
      rowId: row.rowId,
      status: "wrong_amount",
      signatures: [tx.signature],
      expectedAmount,
      observedAmount: recipientCredit.toString(),
      expectedRecipient: row.recipient,
      observedRecipient: row.recipient,
      expectedMint: row.mint,
      observedMint: row.mint,
    };
  }

  return {
    runId: row.runId,
    rowId: row.rowId,
    status: "paid_once",
    signatures: [tx.signature],
    expectedAmount,
    observedAmount: recipientCredit.toString(),
    expectedRecipient: row.recipient,
    observedRecipient: row.recipient,
    expectedMint: row.mint,
    observedMint: row.mint,
  };
}

export function auditPayouts(
  rows: PayoutRow[],
  transactions: NormalizedTx[],
  payer: string,
): AuditReport {
  const csvMemos = new Set(rows.map((row) => memoFor(row)));
  const memoToMint = new Map(rows.map((row) => [memoFor(row), row.mint] as const));
  const runIds = new Set(rows.map((row) => row.runId));
  const rowAudits: RowAudit[] = [];

  for (const row of rows) {
    const memo = memoFor(row);
    const matches = transactions.filter((tx) => matchesRow(tx, row, payer, memo));
    const finalizedOk = matches.filter((tx) => tx.finalized && !tx.failed);
    const pending = matches.filter((tx) => !tx.finalized && !tx.failed);
    const expectedAmount = row.amountBaseUnits.toString();

    if (pending.length > 0 && finalizedOk.length === 0) {
      rowAudits.push({
        runId: row.runId,
        rowId: row.rowId,
        status: "pending",
        signatures: pending.map((tx) => tx.signature),
        expectedAmount,
        observedAmount: null,
        expectedRecipient: row.recipient,
        observedRecipient: null,
        expectedMint: row.mint,
        observedMint: null,
      });
      continue;
    }

    if (finalizedOk.length > 1) {
      rowAudits.push({
        runId: row.runId,
        rowId: row.rowId,
        status: "duplicated",
        signatures: finalizedOk.map((tx) => tx.signature),
        expectedAmount,
        observedAmount: null,
        expectedRecipient: row.recipient,
        observedRecipient: null,
        expectedMint: row.mint,
        observedMint: null,
      });
      continue;
    }

    if (finalizedOk.length === 1) {
      const paid = finalizedOk[0];
      if (!paid) {
        throw new Error("inconsistent finalized match");
      }
      rowAudits.push(classifyPaidTx(row, paid));
      continue;
    }

    rowAudits.push({
      runId: row.runId,
      rowId: row.rowId,
      status: "missing",
      signatures: matches.map((tx) => tx.signature),
      expectedAmount,
      observedAmount: null,
      expectedRecipient: row.recipient,
      observedRecipient: null,
      expectedMint: row.mint,
      observedMint: null,
    });
  }

  const extras: ExtraTransfer[] = [];
  const seenExtra = new Set<string>();
  for (const tx of transactions) {
    if (!tx.finalized || tx.failed) {
      continue;
    }

    // Memo of a CSV row without a debit from the payer → spoof, not a row match.
    for (const memo of tx.memos) {
      const mint = memoToMint.get(memo);
      if (mint && !payerDebitedMint(tx, payer, mint)) {
        const key = `${tx.signature}:memo_not_from_payer:${memo}`;
        if (!seenExtra.has(key)) {
          seenExtra.add(key);
          extras.push({
            signature: tx.signature,
            memo,
            reason: "memo_not_from_payer",
          });
        }
      }
    }

    const payerDebits = tx.tokenDeltas.filter(
      (delta) => delta.owner === payer && delta.delta < 0n,
    );
    if (payerDebits.length === 0) {
      continue;
    }
    if (tx.memos.length === 0) {
      const key = `${tx.signature}:no_memo`;
      if (!seenExtra.has(key)) {
        seenExtra.add(key);
        extras.push({ signature: tx.signature, memo: null, reason: "no_memo" });
      }
      continue;
    }
    for (const memo of tx.memos) {
      const runId = memo.split("/")[0] ?? "";
      if (runIds.has(runId) && !csvMemos.has(memo)) {
        const key = `${tx.signature}:run_id_not_in_csv:${memo}`;
        if (!seenExtra.has(key)) {
          seenExtra.add(key);
          extras.push({
            signature: tx.signature,
            memo,
            reason: "run_id_not_in_csv",
          });
        }
      }
    }
  }

  return {
    payer,
    rows: rowAudits,
    extras,
    ok: rowAudits.every((row) => row.status === "paid_once"),
  };
}
