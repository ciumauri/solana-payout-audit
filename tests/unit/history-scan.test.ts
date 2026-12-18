import { afterEach, describe, expect, it } from "vitest";
import { memoFor } from "../../src/csv.js";
import {
  DEFAULT_SEND_HISTORY_CAP,
  historyCapRefusalMessage,
  planJournalLessSend,
  scanHistoryForMemoPayments,
  sendHistoryCap,
  unprovenMemos,
  type HistoryLoader,
  type SignaturePageItem,
} from "../../src/core/onchain.js";
import type { NormalizedTx, PayoutRow } from "../../src/types.js";

const payer = "Payer1111111111111111111111111111111111111";
const alice = "Alice1111111111111111111111111111111111111";
const mint = "Mint11111111111111111111111111111111111111";

function row(id: string): PayoutRow {
  return {
    runId: "run",
    rowId: id,
    recipient: alice,
    mint,
    amountBaseUnits: 100n,
  };
}

function item(signature: string): SignaturePageItem {
  return {
    signature,
    confirmationStatus: "finalized",
    err: null,
    slot: 1n,
    blockTime: 1,
  };
}

function noiseTx(signature: string): NormalizedTx {
  return {
    signature,
    finalized: true,
    failed: false,
    memos: [],
    tokenDeltas: [],
    slot: 1n,
    blockTime: 1,
  };
}

function paidTx(signature: string, memo: string): NormalizedTx {
  return {
    signature,
    finalized: true,
    failed: false,
    memos: [memo],
    tokenDeltas: [
      { owner: payer, mint, delta: -100n },
      { owner: alice, mint, delta: 100n },
    ],
    slot: 1n,
    blockTime: 1,
  };
}

function loaderFrom(history: NormalizedTx[]): HistoryLoader {
  return {
    async loadPage(before, limit) {
      const start = before
        ? history.findIndex((tx) => tx.signature === before) + 1
        : 0;
      return history.slice(start, start + limit).map((tx) => item(tx.signature));
    },
    async loadTx(pageItem) {
      const hit = history.find((tx) => tx.signature === pageItem.signature);
      if (!hit) {
        throw new Error(`tx ausente: ${pageItem.signature}`);
      }
      return hit;
    },
  };
}

describe("scanHistoryForMemoPayments", () => {
  afterEach(() => {
    delete process.env.SOLANA_PAYOUT_SEND_HISTORY_CAP;
  });

  it("para cedo quando todos os memos pedidos aparecem", async () => {
    const history = [
      paidTx("sig-1", "run/1"),
      ...Array.from({ length: 20 }, (_, i) => noiseTx(`noise-${i}`)),
    ];
    const scan = await scanHistoryForMemoPayments(
      loaderFrom(history),
      [row("1")],
      payer,
      40,
    );
    expect(scan.found.get("run/1")?.signature).toBe("sig-1");
    expect(scan.signaturesSeen).toBe(1);
    expect(scan.hitCap).toBe(false);
  });

  it("histórico maior que o teto sem achar o memo: hitCap e nada comprovado", async () => {
    const history = Array.from({ length: 80 }, (_, i) => noiseTx(`noise-${i}`));
    const needed = [row("1"), row("2")];
    const scan = await scanHistoryForMemoPayments(
      loaderFrom(history),
      needed,
      payer,
      40,
    );
    expect(scan.signaturesSeen).toBe(40);
    expect(scan.hitCap).toBe(true);
    expect(scan.exhausted).toBe(false);
    expect(scan.found.size).toBe(0);
    const unproven = unprovenMemos(scan, needed);
    expect(unproven).toEqual(["run/1", "run/2"]);
    expect(historyCapRefusalMessage(unproven, 40, 40)).toMatch(/não foi possível provar/);
    let sent = 0;
    expect(() => {
      const found = planJournalLessSend(scan, needed, 40);
      for (const row of needed) {
        if (!found.has(memoFor(row))) {
          sent += 1;
        }
      }
    }).toThrow(/não foi possível provar/);
    expect(sent).toBe(0);
  });

  it("corpo de transação ilegível: recusa e nenhuma linha é enviada", async () => {
    const history = [
      { ...noiseTx("unread-1"), unavailable: true },
      ...Array.from({ length: 3 }, (_, i) => noiseTx(`noise-${i}`)),
    ];
    const needed = [row("1")];
    const scan = await scanHistoryForMemoPayments(
      loaderFrom(history),
      needed,
      payer,
      40,
    );
    expect(scan.exhausted).toBe(true);
    expect(scan.unread).toBe(1);
    expect(unprovenMemos(scan, needed)).toEqual(["run/1"]);
    let sent = 0;
    expect(() => {
      const found = planJournalLessSend(scan, needed, 40);
      for (const row of needed) {
        if (!found.has(memoFor(row))) {
          sent += 1;
        }
      }
    }).toThrow(/não puderam ser lidas/);
    expect(sent).toBe(0);
  });

  it("histórico esgotado antes do teto: unproven vazio mesmo sem achar memo", async () => {
    const history = Array.from({ length: 5 }, (_, i) => noiseTx(`noise-${i}`));
    const needed = [row("1")];
    const scan = await scanHistoryForMemoPayments(
      loaderFrom(history),
      needed,
      payer,
      40,
    );
    expect(scan.exhausted).toBe(true);
    expect(scan.hitCap).toBe(false);
    expect(unprovenMemos(scan, needed)).toEqual([]);
  });

  it("lê o teto da variável de ambiente; padrão 5000", () => {
    expect(sendHistoryCap()).toBe(DEFAULT_SEND_HISTORY_CAP);
    process.env.SOLANA_PAYOUT_SEND_HISTORY_CAP = "200";
    expect(sendHistoryCap()).toBe(200);
  });
});
