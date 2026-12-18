import { describe, expect, it } from "vitest";
import { auditPayouts } from "../../src/core/audit.js";
import type { NormalizedTx, PayoutRow } from "../../src/types.js";

const payer = "Payer1111111111111111111111111111111111111";
const alice = "Alice1111111111111111111111111111111111111";
const bob = "Bob111111111111111111111111111111111111111";
const mint = "Mint11111111111111111111111111111111111111";
const otherMint = "OtherMint111111111111111111111111111111111";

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

describe("auditPayouts", () => {
  it("paid_once quando o memo casa e o saldo creditado é o esperado", () => {
    const report = auditPayouts([row], [tx({ signature: "sig-ok" })], payer);
    expect(report.rows[0]?.status).toBe("paid_once");
    expect(report.rows[0]?.observedAmount).toBe("100");
    expect(report.ok).toBe(true);
  });

  it("missing quando nenhuma transação finalizada carrega o memo", () => {
    const report = auditPayouts([row], [], payer);
    expect(report.rows[0]?.status).toBe("missing");
    expect(report.ok).toBe(false);
  });

  it("duplicated lista as assinaturas quando o memo aparece em dois pagamentos finalizados", () => {
    const report = auditPayouts(
      [row],
      [tx({ signature: "sig-a" }), tx({ signature: "sig-b" })],
      payer,
    );
    expect(report.rows[0]?.status).toBe("duplicated");
    expect(report.rows[0]?.signatures).toEqual(["sig-a", "sig-b"]);
  });

  it("wrong_amount usa a diferença de saldo, não o valor da instrução", () => {
    const report = auditPayouts(
      [row],
      [
        tx({
          signature: "sig-amt",
          tokenDeltas: [
            { owner: payer, mint, delta: -90n },
            { owner: alice, mint, delta: 90n },
          ],
        }),
      ],
      payer,
    );
    expect(report.rows[0]?.status).toBe("wrong_amount");
    expect(report.rows[0]?.observedAmount).toBe("90");
  });

  it("wrong_recipient quando o crédito do mint vai para outra carteira", () => {
    const report = auditPayouts(
      [row],
      [
        tx({
          signature: "sig-to",
          tokenDeltas: [
            { owner: payer, mint, delta: -100n },
            { owner: bob, mint, delta: 100n },
          ],
        }),
      ],
      payer,
    );
    expect(report.rows[0]?.status).toBe("wrong_recipient");
    expect(report.rows[0]?.observedRecipient).toBe(bob);
  });

  it("wrong_mint quando o pagador debitou o mint da linha mas o crédito foi noutro mint", () => {
    const report = auditPayouts(
      [row],
      [
        tx({
          signature: "sig-mint",
          tokenDeltas: [
            { owner: payer, mint, delta: -100n },
            { owner: alice, mint: otherMint, delta: 100n },
          ],
        }),
      ],
      payer,
    );
    expect(report.rows[0]?.status).toBe("wrong_mint");
    expect(report.rows[0]?.observedMint).toBe(otherMint);
  });

  it("pending quando o memo existe mas a transação ainda não finalizou", () => {
    const report = auditPayouts(
      [row],
      [tx({ signature: "sig-pending", finalized: false })],
      payer,
    );
    expect(report.rows[0]?.status).toBe("pending");
    expect(report.ok).toBe(false);
  });

  it("lista transferências do run_id fora do CSV e as sem memo", () => {
    const report = auditPayouts(
      [row],
      [
        tx({ signature: "sig-ok" }),
        tx({
          signature: "sig-extra",
          memos: ["run/9"],
          tokenDeltas: [
            { owner: payer, mint, delta: -5n },
            { owner: bob, mint, delta: 5n },
          ],
        }),
        tx({
          signature: "sig-nomemo",
          memos: [],
          tokenDeltas: [
            { owner: payer, mint, delta: -7n },
            { owner: bob, mint, delta: 7n },
          ],
        }),
      ],
      payer,
    );
    expect(report.extras).toEqual([
      { signature: "sig-extra", memo: "run/9", reason: "run_id_not_in_csv" },
      { signature: "sig-nomemo", memo: null, reason: "no_memo" },
    ]);
  });

  it("memo de terceiro sem débito do pagador não marca duplicated; vai a extras", () => {
    const legitimate = tx({ signature: "sig-ok" });
    const spoof = tx({
      signature: "sig-spoof",
      tokenDeltas: [
        { owner: bob, mint, delta: -100n },
        { owner: alice, mint, delta: 100n },
      ],
    });
    const report = auditPayouts([row], [legitimate, spoof], payer);
    expect(report.rows[0]?.status).toBe("paid_once");
    expect(report.rows[0]?.signatures).toEqual(["sig-ok"]);
    expect(report.extras).toContainEqual({
      signature: "sig-spoof",
      memo: "run/1",
      reason: "memo_not_from_payer",
    });
    expect(report.ok).toBe(true);
  });

  it("extras só consideram débito do próprio pagador", () => {
    const report = auditPayouts(
      [row],
      [
        tx({ signature: "sig-ok" }),
        tx({
          signature: "sig-other-wallet",
          memos: [],
          tokenDeltas: [
            { owner: bob, mint, delta: -7n },
            { owner: alice, mint, delta: 7n },
          ],
        }),
      ],
      payer,
    );
    expect(report.extras.find((e) => e.signature === "sig-other-wallet")).toBeUndefined();
  });
});
