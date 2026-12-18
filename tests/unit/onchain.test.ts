import { describe, expect, it } from "vitest";
import {
  findPayerMemoPayment,
  indexPayerMemoPayments,
  payerDebitedMint,
} from "../../src/core/onchain.js";
import type { NormalizedTx, PayoutRow } from "../../src/types.js";

const payer = "Payer1111111111111111111111111111111111111";
const alice = "Alice1111111111111111111111111111111111111";
const mint = "Mint11111111111111111111111111111111111111";
const other = "Other1111111111111111111111111111111111111";

const row: PayoutRow = {
  runId: "run",
  rowId: "1",
  recipient: alice,
  mint,
  amountBaseUnits: 100n,
};

function tx(partial: Partial<NormalizedTx> & Pick<NormalizedTx, "signature">): NormalizedTx {
  return {
    finalized: true,
    failed: false,
    memos: ["run/1"],
    tokenDeltas: [
      { owner: payer, mint, delta: -100n },
      { owner: alice, mint, delta: 100n },
    ],
    slot: 1n,
    blockTime: 1,
    ...partial,
  };
}

describe("findPayerMemoPayment", () => {
  it("acha pagamento finalizado com memo e débito do pagador", () => {
    const hit = findPayerMemoPayment([tx({ signature: "sig" })], "run/1", payer, mint);
    expect(hit?.signature).toBe("sig");
  });

  it("ignora memo sem débito do pagador", () => {
    const spoof = tx({
      signature: "spoof",
      tokenDeltas: [
        { owner: other, mint, delta: -100n },
        { owner: alice, mint, delta: 100n },
      ],
    });
    expect(findPayerMemoPayment([spoof], "run/1", payer, mint)).toBeUndefined();
    expect(payerDebitedMint(spoof, payer, mint)).toBe(false);
  });

  it("indexa uma vez por memo para a rodada", () => {
    const index = indexPayerMemoPayments([tx({ signature: "sig" })], [row], payer);
    expect(index.get("run/1")?.signature).toBe("sig");
  });
});
