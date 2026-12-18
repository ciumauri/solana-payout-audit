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
import { indexPayerMemoPayments } from "./core/onchain.js";
import { Journal } from "./journal.js";
import {
  assertDevnetGenesis,
  createRpc,
  loadNormalizedHistory,
  maybeTestPause,
  observeSignature,
  withBackoff,
  type SolanaRpc,
} from "./rpc.js";
import type { PayoutRow } from "./types.js";

export type SendResult = {
  runId: string;
  rowId: string;
  action:
    | "skipped_confirmed"
    | "skipped_on_chain"
    | "confirmed"
    | "pending"
    | "resent"
    | "sent";
  signature: string | null;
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
  try {
    await maybeTestPause(rpc, "after_intent");
    await broadcast(rpc, signed.transaction);
    await maybeTestPause(rpc, "after_send");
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
    journal.append(resolution === "failed" ? "failed" : "expired", {
      runId: row.runId,
      rowId: row.rowId,
      signature: signed.signature,
      lastValidBlockHeight: signed.lastValidBlockHeight.toString(),
      error: `broadcast resolution ${resolution}`,
    });
    throw new Error(`send não confirmou: ${resolution}`);
  } catch (error) {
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
    journal.append(resolution === "failed" ? "failed" : "expired", {
      runId: row.runId,
      rowId: row.rowId,
      signature: signed.signature,
      lastValidBlockHeight: signed.lastValidBlockHeight.toString(),
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export async function sendPayouts(options: {
  rows: PayoutRow[];
  rpcUrl: string;
  journalPath: string;
  payer: KeyPairSigner;
}): Promise<SendResult[]> {
  const rpc = createRpc(options.rpcUrl);
  await assertDevnetGenesis(rpc);
  const journal = new Journal(options.journalPath);
  // Uma consulta de histórico por rodada — idempotência sem depender do journal.
  const history = await loadNormalizedHistory(rpc, options.payer.address);
  const onChainByMemo = indexPayerMemoPayments(
    history,
    options.rows,
    options.payer.address,
  );
  const results: SendResult[] = [];

  for (const row of options.rows) {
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

    // Sem confirmed no journal: a rede é a fonte de verdade (memo + débito do pagador).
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

    results.push(await sendFresh(rpc, journal, options.payer, row, Boolean(last)));
    // Pausa curta entre linhas no RPC público (evita 429 em rajada).
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return results;
}
