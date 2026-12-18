import { createSolanaRpc, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { SUPPORTED_MEMO_PROGRAM_ADDRESSES } from "@solana-program/memo";
import type { HistoryLoader } from "./core/onchain.js";
import type { NormalizedTx, SignatureObservation, TokenDelta } from "./types.js";

export const OFFICIAL_DEVNET_RPC = "https://api.devnet.solana.com";
/**
 * Canonical public-devnet genesis hash (constant).
 * `send` compares the RPC `getGenesisHash` response to this value and refuses
 * any other cluster. There is no bypass flag.
 */
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

export type SolanaRpc = Rpc<SolanaRpcApi>;

export function createRpc(url: string): SolanaRpc {
  return createSolanaRpc(url);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(error: unknown): string {
  if (error instanceof Error) {
    const cause =
      error.cause instanceof Error
        ? error.cause.message
        : error.cause != null
          ? String(error.cause)
          : "";
    return `${error.name} ${error.message} ${cause}`;
  }
  if (typeof error === "object" && error !== null) {
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error);
}

export async function withBackoff<T>(fn: () => Promise<T>, attempts = 10): Promise<T> {
  let delay = 800;
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const message = errorText(error);
      const retryable =
        /429|503|502|timeout|Too many|rate|HTTP error \(429\)|ECONNRESET|ETIMEDOUT|fetch failed/i.test(
          message,
        ) ||
        (typeof error === "object" &&
          error !== null &&
          "status" in error &&
          [429, 502, 503].includes(Number((error as { status: unknown }).status)));
      if (!retryable || i === attempts - 1) {
        throw error;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 15_000);
    }
  }
  throw lastError;
}

export function isLoopbackRpc(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

/** Refuse unless RPC genesis equals the hardcoded public-devnet constant. */
export async function assertDevnetGenesis(rpc: SolanaRpc): Promise<string> {
  const genesis = String(await withBackoff(() => rpc.getGenesisHash().send()));
  if (genesis === DEVNET_GENESIS_HASH) {
    return genesis;
  }
  throw new Error(
    `send recusado: genesis hash ${genesis} não é o da devnet (${DEVNET_GENESIS_HASH})`,
  );
}

/**
 * Test-only pauses for crash drills (open-intent windows).
 * Env:
 * - SOLANA_PAYOUT_TEST_PAUSE_AFTER_INTENT_MS — after journal `intent`, before broadcast
 * - SOLANA_PAYOUT_TEST_PAUSE_AFTER_SEND_MS — after broadcast, before journal `confirmed`
 * Refused unless RPC genesis is the hardcoded public-devnet constant.
 */
export async function maybeTestPause(
  rpc: SolanaRpc,
  which: "after_intent" | "after_send",
): Promise<void> {
  const envKey =
    which === "after_intent"
      ? "SOLANA_PAYOUT_TEST_PAUSE_AFTER_INTENT_MS"
      : "SOLANA_PAYOUT_TEST_PAUSE_AFTER_SEND_MS";
  const raw = process.env[envKey];
  if (raw === undefined || raw === "") {
    return;
  }
  const ms = Number(raw);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error(`${envKey} deve ser um número >= 0`);
  }
  if (ms === 0) {
    return;
  }
  await assertDevnetGenesis(rpc);
  console.error(`[test-pause] ${envKey}=${ms} (somente devnet)`);
  await sleep(ms);
}

export async function observeSignature(
  rpc: SolanaRpc,
  signature: string,
): Promise<SignatureObservation> {
  const result = await withBackoff(() =>
    rpc
      .getSignatureStatuses([signature as never], {
        searchTransactionHistory: true,
      })
      .send(),
  );
  const status = result.value[0];
  if (!status) {
    return { found: false, finalized: false, failed: false };
  }
  return {
    found: true,
    finalized: status.confirmationStatus === "finalized",
    failed: status.err !== null,
  };
}

type JsonParsedTx = {
  slot?: number | bigint;
  blockTime?: number | null;
  meta?: {
    err?: unknown;
    innerInstructions?: Array<{
      instructions?: Array<{
        programId?: string;
        program?: string;
        parsed?: unknown;
        data?: string;
      }>;
    }> | null;
    preTokenBalances?: Array<{
      mint?: string;
      owner?: string;
      uiTokenAmount?: { amount?: string };
    }> | null;
    postTokenBalances?: Array<{
      mint?: string;
      owner?: string;
      uiTokenAmount?: { amount?: string };
    }> | null;
  } | null;
  transaction?: {
    message?: {
      instructions?: Array<{
        programId?: string;
        program?: string;
        parsed?: unknown;
        data?: string;
      }>;
    };
  };
};

function decodeMemoData(data: string): string {
  try {
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > 0) {
      const asUtf8 = bytes.toString("utf8");
      if ([...asUtf8].every((ch) => ch === "\uFFFD" ? false : true) && /[\x20-\x7E]/.test(asUtf8)) {
        return asUtf8;
      }
    }
  } catch {
    // fall through to base58
  }
  try {
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let zeros = 0;
    while (zeros < data.length && data[zeros] === "1") zeros += 1;
    let value = 0n;
    for (const ch of data) {
      const idx = alphabet.indexOf(ch);
      if (idx < 0) {
        return data;
      }
      value = value * 58n + BigInt(idx);
    }
    const bytes: number[] = [];
    while (value > 0n) {
      bytes.push(Number(value % 256n));
      value /= 256n;
    }
    bytes.reverse();
    return Buffer.from([...Array(zeros).fill(0), ...bytes]).toString("utf8");
  } catch {
    return data;
  }
}

function memoFromInstruction(instruction: {
  programId?: string;
  program?: string;
  parsed?: unknown;
  data?: string;
}): string | null {
  if (instruction.program === "spl-memo" && typeof instruction.parsed === "string") {
    return instruction.parsed;
  }
  const programId = instruction.programId ?? "";
  if (
    SUPPORTED_MEMO_PROGRAM_ADDRESSES.includes(programId as never) &&
    typeof instruction.data === "string"
  ) {
    return decodeMemoData(instruction.data);
  }
  return null;
}

export function extractMemos(tx: JsonParsedTx): string[] {
  const memos: string[] = [];
  for (const instruction of tx.transaction?.message?.instructions ?? []) {
    const memo = memoFromInstruction(instruction);
    if (memo !== null) {
      memos.push(memo);
    }
  }
  for (const group of tx.meta?.innerInstructions ?? []) {
    for (const instruction of group.instructions ?? []) {
      const memo = memoFromInstruction(instruction);
      if (memo !== null) {
        memos.push(memo);
      }
    }
  }
  return memos;
}

function amountOf(entry: { uiTokenAmount?: { amount?: string } } | undefined): bigint {
  return BigInt(entry?.uiTokenAmount?.amount ?? "0");
}

export function tokenDeltasFromMeta(tx: JsonParsedTx): TokenDelta[] {
  const pre = tx.meta?.preTokenBalances ?? [];
  const post = tx.meta?.postTokenBalances ?? [];
  const keys = new Set<string>();
  const preMap = new Map<string, { owner: string; mint: string; amount: bigint }>();
  const postMap = new Map<string, { owner: string; mint: string; amount: bigint }>();
  for (const entry of pre) {
    const owner = entry.owner ?? "";
    const mint = entry.mint ?? "";
    const key = `${owner}|${mint}|${pre.indexOf(entry)}`;
    void key;
    const mapKey = `${owner}|${mint}`;
    const current = preMap.get(mapKey);
    preMap.set(mapKey, {
      owner,
      mint,
      amount: (current?.amount ?? 0n) + amountOf(entry),
    });
    keys.add(mapKey);
  }
  for (const entry of post) {
    const owner = entry.owner ?? "";
    const mint = entry.mint ?? "";
    const mapKey = `${owner}|${mint}`;
    const current = postMap.get(mapKey);
    postMap.set(mapKey, {
      owner,
      mint,
      amount: (current?.amount ?? 0n) + amountOf(entry),
    });
    keys.add(mapKey);
  }
  const deltas: TokenDelta[] = [];
  for (const key of keys) {
    const before = preMap.get(key)?.amount ?? 0n;
    const after = postMap.get(key)?.amount ?? 0n;
    const [owner, mint] = key.split("|");
    if (!owner || !mint) continue;
    const delta = after - before;
    if (delta !== 0n) {
      deltas.push({ owner, mint, delta });
    }
  }
  return deltas;
}

async function normalizeSignatureItem(
  rpc: SolanaRpc,
  item: {
    signature: string;
    confirmationStatus?: string | null;
    err: unknown;
    slot: bigint;
    blockTime?: number | null;
  },
): Promise<NormalizedTx> {
  const raw = await withBackoff(() =>
    rpc
      .getTransaction(item.signature as never, {
        commitment: "finalized",
        encoding: "jsonParsed",
        maxSupportedTransactionVersion: 1,
      })
      .send(),
  );
  if (!raw) {
    const confirmed = await withBackoff(() =>
      rpc
        .getTransaction(item.signature as never, {
          commitment: "confirmed",
          encoding: "jsonParsed",
          maxSupportedTransactionVersion: 1,
        })
        .send(),
    );
    if (confirmed) {
      const parsed = confirmed as unknown as JsonParsedTx;
      return {
        signature: item.signature,
        finalized: false,
        failed: parsed.meta?.err != null,
        memos: extractMemos(parsed),
        tokenDeltas: tokenDeltasFromMeta(parsed),
        slot: parsed.slot === undefined ? item.slot : BigInt(parsed.slot),
        blockTime: parsed.blockTime ?? item.blockTime ?? null,
      };
    }
    return {
      signature: item.signature,
      finalized: item.confirmationStatus === "finalized",
      failed: item.err !== null,
      memos: [],
      tokenDeltas: [],
      slot: item.slot,
      blockTime: item.blockTime ?? null,
      unavailable: true,
    };
  }
  const parsed = raw as unknown as JsonParsedTx;
  return {
    signature: item.signature,
    finalized: true,
    failed: parsed.meta?.err != null,
    memos: extractMemos(parsed),
    tokenDeltas: tokenDeltasFromMeta(parsed),
    slot: parsed.slot === undefined ? item.slot : BigInt(parsed.slot),
    blockTime: parsed.blockTime ?? item.blockTime ?? null,
  };
}

export async function loadNormalizedHistory(
  rpc: SolanaRpc,
  payer: string,
  options?: { fromSlot?: bigint; toSlot?: bigint; maxSignatures?: number },
): Promise<NormalizedTx[]> {
  const maxSignatures = options?.maxSignatures;
  const signatures: Array<{
    signature: string;
    confirmationStatus?: string | null;
    err: unknown;
    slot: bigint;
    blockTime?: number | null;
  }> = [];
  let before: string | undefined;
  for (;;) {
    const pageLimit = Math.min(
      1000,
      maxSignatures === undefined ? 1000 : Math.max(1, maxSignatures - signatures.length),
    );
    const page = await withBackoff(() =>
      rpc
        .getSignaturesForAddress(payer as never, {
          commitment: "confirmed",
          limit: pageLimit,
          ...(before ? { before: before as never } : {}),
        })
        .send(),
    );
    if (page.length === 0) {
      break;
    }
    for (const item of page) {
      signatures.push({
        signature: String(item.signature),
        confirmationStatus: item.confirmationStatus ?? null,
        err: item.err,
        slot: BigInt(item.slot),
        blockTime: item.blockTime === undefined ? null : Number(item.blockTime),
      });
    }
    before = String(page[page.length - 1]?.signature ?? "");
    if (page.length < pageLimit) {
      break;
    }
    if (maxSignatures !== undefined && signatures.length >= maxSignatures) {
      break;
    }
  }

  const txs: NormalizedTx[] = [];
  for (const item of signatures) {
    if (options?.fromSlot !== undefined && item.slot < options.fromSlot) {
      continue;
    }
    if (options?.toSlot !== undefined && item.slot > options.toSlot) {
      continue;
    }
    txs.push(await normalizeSignatureItem(rpc, item));
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  return txs;
}

export function rpcHistoryLoader(rpc: SolanaRpc, payer: string): HistoryLoader {
  return {
    async loadPage(before, limit) {
      const page = await withBackoff(() =>
        rpc
          .getSignaturesForAddress(payer as never, {
            commitment: "confirmed",
            limit,
            ...(before ? { before: before as never } : {}),
          })
          .send(),
      );
      return page.map((item) => ({
        signature: String(item.signature),
        confirmationStatus: item.confirmationStatus ?? null,
        err: item.err,
        slot: BigInt(item.slot),
        blockTime: item.blockTime === undefined ? null : Number(item.blockTime),
      }));
    },
    async loadTx(item) {
      const tx = await normalizeSignatureItem(rpc, item);
      await new Promise((resolve) => setTimeout(resolve, 120));
      return tx;
    },
  };
}
