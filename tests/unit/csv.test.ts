import { describe, expect, it } from "vitest";
import { CsvValidationError, MAX_MEMO_BYTES, parsePayoutCsv } from "../../src/csv.js";

const recipient = "7EqQdEULxWcraVx3mXKFjc84LhCkMGZCkRuDpvcMwJeK";
const mint = "So11111111111111111111111111111111111111112";

function csv(rows: string[]): string {
  return ["run_id,row_id,recipient,mint,amount_base_units", ...rows].join("\n");
}

describe("parsePayoutCsv", () => {
  it("lê valores em unidades-base como BigInt", () => {
    const rows = parsePayoutCsv(csv([`run,1,${recipient},${mint},1000000`]));
    expect(rows[0]?.amountBaseUnits).toBe(1000000n);
  });

  it("rejeita endereço inválido antes de qualquer envio", () => {
    expect(() => parsePayoutCsv(csv([`run,1,not-an-address,${mint},1`]))).toThrow(
      CsvValidationError,
    );
  });

  it("rejeita valor zero ou negativo", () => {
    expect(() => parsePayoutCsv(csv([`run,1,${recipient},${mint},0`]))).toThrow(/positivo/);
    expect(() => parsePayoutCsv(csv([`run,1,${recipient},${mint},-1`]))).toThrow(/positivo/);
  });

  it("rejeita (run_id, row_id) repetido no arquivo inteiro", () => {
    expect(() =>
      parsePayoutCsv(
        csv([
          `run,1,${recipient},${mint},1`,
          `run,1,${recipient},${mint},2`,
        ]),
      ),
    ).toThrow(/repetido/);
  });

  it("rejeita memo run_id/row_id acima do limite de bytes", () => {
    const runId = "r".repeat(MAX_MEMO_BYTES);
    expect(() => parsePayoutCsv(csv([`${runId},1,${recipient},${mint},1`]))).toThrow(
      /máx/,
    );
  });
});
