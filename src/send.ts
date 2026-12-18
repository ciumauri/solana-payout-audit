import { readFileSync } from "node:fs";
import {
  address,
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  getSignatureFromTransaction,
  pipe,
  sendTransactionWithoutConfirmingFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type KeyPairSigner,
} from "@solana/kit";
import { getAddMemoInstruction } from "@solana-program/memo";
import {
  fetchMint,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { memoFor } from "./csv.js";
import {
  DEFAULT_EXPIRY_MARGIN_BLOCKS,
  resolveIntent,
} from "./core/expiry.js";
import {
  planJournalLessSend,
  scanHistoryForMemoPayments,
  sendHistoryCap,
} from "./core/onchain.js";
import { Journal } from "./journal.js";
import { FileLock } from "./lock.js";
import {
  assertDevnetGenesis,
  createRpc,
  maybeTestPause,
  rpcHistoryLoader,
  observeSignature,
  withBackoff,
  type SolanaRpc,
} from "./rpc.js";
import type { NormalizedTx, PayoutRow } from "./types.js";

export type SendResult = {
  runId: string;
  rowId: string;
  action:
    | "skipped_confirmed"
    | "skipped_on_chain"
    | "confirmed"
    | "pending"
    | "resent"
    | "sent"
    | "failed"
    | "expired";
  signature: string | null;
  error?: string;
};

export async function loadPayerFromEnv(): Promise<KeyPairSigner> {
  const path = process.env.PAYER_KEYPAIR_PATH;
  if (!path) {
    throw new Error("defina PAYER_KEYPAIR_PATH com o arquivo da chave do pagador");
  }
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(raw) || raw.some((value) => typeof value !== "number")) {
    throw new Error("PAYER_KEYPAIR_PATH deve apontar para um JSON de bytes da chave");
  }
  return createKeyPairSignerFromBytes(Uint8Array.from(raw as number[]));
}

function expiryMarginBlocks(): bigint {
  const raw = process.env.SOLANA_PAYOUT_EXPIRY_MARGIN_BLOCKS;
  if (raw === undefined || raw === "") {
    return DEFAULT_EXPIRY_MARGIN_BLOCKS;
  }
  const value = BigInt(raw);
  if (value < 0n) {
    throw new Error("SOLANA_PAYOUT_EXPIRY_MARGIN_BLOCKS deve ser >= 0");
  }
  return value;
}

async function confirmSignature(
  rpc: SolanaRpc,
  signature: string,
  lastValidBlockHeight: bigint,
): Promise<"confirmed" | "failed" | "expired" | "pending"> {
  const started = Date.now();
  const margin = expiryMarginBlocks();
  let consecutiveNotFound = 0;
  for (;;) {
    // Altura finalizada ANTES do status — evita expirar com nó atrasado no status.
    const height = BigInt(
      await withBackoff(() => rpc.getBlockHeight({ commitment: "finalized" }).send()),
    );
    const observation = await observeSignature(rpc, signature);
    if (!observation.found) {
      consecutiveNotFound += 1;
    } else {
      consecutiveNotFound = 0;
    }
    const resolution = resolveIntent(observation, height, lastValidBlockHeight, {
      marginBlocks: margin,
      consecutiveNotFound,
    });
    if (resolution !== "pending") {
      return resolution;
    }
    if (Date.now() - started > 90_000) {
      return "pending";
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
}

async function buildAndSign(rpc: SolanaRpc, payer: KeyPairSigner, row: PayoutRow) {
  const mintAddress = address(row.mint);
  const mint = await withBackoff(() => fetchMint(rpc, mintAddress));
  const [sourceAta] = await findAssociatedTokenPda({
    mint: mintAddress,
    owner: payer.address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const recipient = address(row.recipient);
  const [destAta] = await findAssociatedTokenPda({
    mint: mintAddress,
    owner: recipient,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const createDest = await getCreateAssociatedTokenIdempotentInstructionAsync({
    payer,
    ata: destAta,
    owner: recipient,
    mint: mintAddress,
  });
  const transfer = getTransferCheckedInstruction({
    source: sourceAta,
    mint: mintAddress,
    destination: destAta,
    authority: payer,
    amount: row.amountBaseUnits,
    decimals: mint.data.decimals,
  });
  const memo = getAddMemoInstruction({ memo: memoFor(row) });
  const latest = await withBackoff(() =>
    rpc.getLatestBlockhash({ commitment: "finalized" }).send(),
  );
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => setTransactionMessageFeePayerSigner(payer, tx),
    (tx) => setTransactionMessageLifetimeUsingBlockhash(latest.value, tx),
    (tx) => appendTransactionMessageInstructions([createDest, transfer, memo], tx),
  );
  const transaction = await signTransactionMessageWithSigners(message);
  assertIsTransactionWithBlockhashLifetime(transaction);
  return {
    signature: String(getSignatureFromTransaction(transaction)),
    lastValidBlockHeight: BigInt(latest.value.lastValidBlockHeight),
    transaction,
  };
}

async function broadcast(
  rpc: SolanaRpc,
  transaction: Awaited<ReturnType<typeof buildAndSign>>["transaction"],
): Promise<void> {
  // HTTP only — public RPCs often 429 WebSocket subscription fans.
  const sendTransaction = sendTransactionWithoutConfirmingFactory({ rpc });
  await withBackoff(() => sendTransaction(transaction, { commitment: "confirmed" }));
}

async function sendFresh(
  rpc: SolanaRpc,
  journal: Journal,
  payer: KeyPairSigner,
  row: PayoutRow,
  resent: boolean,
): Promise<SendResult> {
  const signed = await buildAndSign(rpc, payer, row);
  journal.append("intent", {
    runId: row.runId,
    rowId: row.rowId,
    signature: signed.signature,
    lastValidBlockHeight: signed.lastValidBlockHeight.toString(),
  });

  let broadcastError: unknown;
  try {
    await maybeTestPause(rpc, "after_intent");
    await broadcast(rpc, signed.transaction);
    await maybeTestPause(rpc, "after_send");
  } catch (error) {
    broadcastError = error;
  }

  const resolution = await confirmSignature(
    rpc,
    signed.signature,
    signed.lastValidBlockHeight,
  );
  if (resolution === "confirmed") {
    journal.append("confirmed", {
      runId: row.runId,
      rowId: row.rowId,
      signature: signed.signature,
      lastValidBlockHeight: signed.lastValidBlockHeight.toString(),
    });
    return {
      runId: row.runId,
      rowId: row.rowId,
      action: resent ? "resent" : "sent",
      signature: signed.signature,
    };
  }
  if (resolution === "pending") {
    return {
      runId: row.runId,
      rowId: row.rowId,
      action: "pending",
      signature: signed.signature,
    };
  }

  const errorText =
    broadcastError instanceof Error
      ? broadcastError.message
      : broadcastError != null
        ? String(broadcastError)
        : `broadcast resolution ${resolution}`;
  // Grava expired/failed uma única vez — não relança para não derrubar a rodada.
  journal.append(resolution === "failed" ? "failed" : "expired", {
    runId: row.runId,
    rowId: row.rowId,
    signature: signed.signature,
    lastValidBlockHeight: signed.lastValidBlockHeight.toString(),
    error: errorText,
  });
  return {
    runId: row.runId,
    rowId: row.rowId,
    action: resolution === "failed" ? "failed" : "expired",
    signature: signed.signature,
    error: errorText,
  };
}

export async function sendPayouts(options: {
  rows: PayoutRow[];
  rpcUrl: string;
  journalPath: string;
  payer: KeyPairSigner;
}): Promise<SendResult[]> {
  const rpc = createRpc(options.rpcUrl);
  await assertDevnetGenesis(rpc);
  const lock = new FileLock(`${options.journalPath}.lock`);
  lock.acquire();
  try {
    return await sendPayoutsLocked(rpc, options);
  } finally {
    lock.release();
  }
}

async function sendPayoutsLocked(
  rpc: SolanaRpc,
  options: {
    rows: PayoutRow[];
    rpcUrl: string;
    journalPath: string;
    payer: KeyPairSigner;
  },
): Promise<SendResult[]> {
  const journal = new Journal(options.journalPath);
  const results: SendResult[] = [];
  const needingProof: PayoutRow[] = [];
  const lastByKey = new Map<string, ReturnType<Journal["lastFor"]>>();

  for (const row of options.rows) {
    const key = `${row.runId}/${row.rowId}`;
    let last = journal.lastFor(row.runId, row.rowId);
    if (last?.event === "confirmed") {
      results.push({
        runId: row.runId,
        rowId: row.rowId,
        action: "skipped_confirmed",
        signature: last.signature,
      });
      continue;
    }

    if (last?.event === "intent") {
      const lastValid = BigInt(last.lastValidBlockHeight);
      const resolution = await confirmSignature(rpc, last.signature, lastValid);
      if (resolution === "confirmed") {
        journal.append("confirmed", {
          runId: row.runId,
          rowId: row.rowId,
          signature: last.signature,
          lastValidBlockHeight: last.lastValidBlockHeight,
        });
        results.push({
          runId: row.runId,
          rowId: row.rowId,
          action: "confirmed",
          signature: last.signature,
        });
        continue;
      }
      if (resolution === "pending") {
        results.push({
          runId: row.runId,
          rowId: row.rowId,
          action: "pending",
          signature: last.signature,
        });
        continue;
      }
      journal.append(resolution === "failed" ? "failed" : "expired", {
        runId: row.runId,
        rowId: row.rowId,
        signature: last.signature,
        lastValidBlockHeight: last.lastValidBlockHeight,
        ...(resolution === "failed" ? { error: "transaction failed" } : {}),
      });
      last = journal.lastFor(row.runId, row.rowId);
    }

    lastByKey.set(key, last);
    needingProof.push(row);
  }

  let onChainByMemo = new Map<string, NormalizedTx>();
  if (needingProof.length > 0) {
    const cap = sendHistoryCap();
    console.error(
      `[send] varrendo histórico do pagador (teto ${cap} assinaturas)…`,
    );
    const scan = await scanHistoryForMemoPayments(
      rpcHistoryLoader(rpc, options.payer.address),
      needingProof,
      options.payer.address,
      cap,
    );
    console.error(
      `[send] histórico ${scan.signaturesSeen} assinaturas; encontrados ${scan.found.size}/${needingProof.length}; exhausted=${scan.exhausted} hitCap=${scan.hitCap}`,
    );
    onChainByMemo = planJournalLessSend(scan, needingProof, cap);
  }

  for (const row of needingProof) {
    const last = lastByKey.get(`${row.runId}/${row.rowId}`);
    const memo = memoFor(row);
    const existing = onChainByMemo.get(memo);
    if (existing) {
      journal.append("confirmed", {
        runId: row.runId,
        rowId: row.rowId,
        signature: existing.signature,
        lastValidBlockHeight: existing.slot?.toString() ?? "0",
      });
      results.push({
        runId: row.runId,
        rowId: row.rowId,
        action: "skipped_on_chain",
        signature: existing.signature,
      });
      continue;
    }

    try {
      results.push(await sendFresh(rpc, journal, options.payer, row, Boolean(last)));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({
        runId: row.runId,
        rowId: row.rowId,
        action: "failed",
        signature: null,
        error: message,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }

  // Preserve CSV order in CLI output.
  const order = new Map(options.rows.map((row, index) => [`${row.runId}/${row.rowId}`, index]));
  results.sort(
    (a, b) =>
      (order.get(`${a.runId}/${a.rowId}`) ?? 0) - (order.get(`${b.runId}/${b.rowId}`) ?? 0),
  );
  return results;
}

/** Linhas que ainda não estão pagas / confirmadas nesta rodada. */
export function unpaidResults(results: SendResult[]): SendResult[] {
  return results.filter(
    (result) =>
      result.action === "pending" ||
      result.action === "failed" ||
      result.action === "expired",
  );
}
