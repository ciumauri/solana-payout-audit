/**
 * Integração contra RPC com genesis da devnet pública.
 *
 * `send` exige DEVNET_GENESIS_HASH e não tem bypass. Um solana-test-validator
 * local tem outro genesis — estes testes são pulados fora da devnet.
 *
 * Rode com `SOLANA_RPC_URL=https://api.devnet.solana.com npm run test:local`
 * e PAYER_KEYPAIR_PATH com SOL de devnet (caro / rate-limit).
 */
import { generateKeyPairSigner } from "@solana/kit";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runAudit } from "../../src/audit-cmd.js";
import { createTestMint } from "../../src/chain.js";
import { createRpc, DEVNET_GENESIS_HASH } from "../../src/rpc.js";
import { loadPayerFromEnv, sendPayouts } from "../../src/send.js";
import { address } from "@solana/kit";
import type { PayoutRow } from "../../src/types.js";

const rpcUrl = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";

async function isPublicDevnet(): Promise<boolean> {
  try {
    const genesis = String(await createRpc(rpcUrl).getGenesisHash().send());
    return genesis === DEVNET_GENESIS_HASH;
  } catch {
    return false;
  }
}

describe("devnet journal-less idempotency", () => {
  it("send → apaga journal → send de novo → audit paid_once sem duplicata", async ({ skip }) => {
    if (!(await isPublicDevnet())) {
      skip("RPC não é a devnet pública");
    }
    if (!process.env.PAYER_KEYPAIR_PATH) {
      skip("defina PAYER_KEYPAIR_PATH com SOL de devnet");
    }
    mkdirSync(".local-validator", { recursive: true });
    const journalPath = ".local-validator/journal-idempotency.jsonl";
    writeFileSync(journalPath, "");
    const payer = await loadPayerFromEnv();
    const recipients = [await generateKeyPairSigner(), await generateKeyPairSigner()];
    const { mint } = await createTestMint({
      rpcUrl,
      payer,
      decimals: 6,
      amount: 1_000_000n,
    });
    const runId = `idem-${Date.now()}`;
    const rows: PayoutRow[] = recipients.map((recipient, index) => ({
      runId,
      rowId: String(index + 1),
      recipient: recipient.address,
      mint,
      amountBaseUnits: 10_000n,
    }));

    const first = await sendPayouts({ rows, rpcUrl, journalPath, payer });
    expect(first.every((result) => result.action === "sent")).toBe(true);

    unlinkSync(journalPath);
    writeFileSync(journalPath, "");

    const second = await sendPayouts({ rows, rpcUrl, journalPath, payer });
    expect(second.every((result) => result.action === "skipped_on_chain")).toBe(true);
    expect(second.map((r) => r.signature)).toEqual(first.map((r) => r.signature));

    const report = await runAudit({ rows, payer: payer.address, rpcUrl });
    expect(report.rows.every((row) => row.status === "paid_once")).toBe(true);
    expect(report.extras).toEqual([]);
    expect(report.ok).toBe(true);
  }, 1_800_000);

  it("60 linhas pagas, journal apagado: teto 40 recusa; teto 200 skipped_on_chain", async ({ skip }) => {
    if (!(await isPublicDevnet())) {
      skip("RPC não é a devnet pública");
    }
    if (!process.env.PAYER_KEYPAIR_PATH) {
      skip("defina PAYER_KEYPAIR_PATH com SOL de devnet");
    }
    mkdirSync(".local-validator", { recursive: true });
    const journalPath = ".local-validator/journal-cap.jsonl";
    writeFileSync(journalPath, "");
    const payer = await loadPayerFromEnv();
    const lamports = (
      await createRpc(rpcUrl).getBalance(address(payer.address)).send()
    ).value;
    if (BigInt(lamports) < 10_000_000n) {
      skip(
        `saldo ${lamports} lamports insuficiente para mint + 60 envios (precisa ~0.01 SOL)`,
      );
    }
    // Um destinatário: 60 ATAs novas custariam ~0.12 SOL; 60 linhas bastam para o teto.
    const recipient = await generateKeyPairSigner();
    const { mint } = await createTestMint({
      rpcUrl,
      payer,
      decimals: 6,
      amount: 2_000_000n,
    });
    const runId = `cap-${Date.now()}`;
    const rows: PayoutRow[] = Array.from({ length: 60 }, (_, index) => ({
      runId,
      rowId: String(index + 1),
      recipient: recipient.address,
      mint,
      amountBaseUnits: 10_000n,
    }));

    const previousCap = process.env.SOLANA_PAYOUT_SEND_HISTORY_CAP;
    try {
      const first = await sendPayouts({ rows, rpcUrl, journalPath, payer });
      expect(first.every((result) => result.action === "sent")).toBe(true);

      unlinkSync(journalPath);
      writeFileSync(journalPath, "");

      process.env.SOLANA_PAYOUT_SEND_HISTORY_CAP = "40";
      await expect(sendPayouts({ rows, rpcUrl, journalPath, payer })).rejects.toThrow(
        /não foi possível provar/,
      );

      unlinkSync(journalPath);
      writeFileSync(journalPath, "");
      process.env.SOLANA_PAYOUT_SEND_HISTORY_CAP = "200";
      const second = await sendPayouts({ rows, rpcUrl, journalPath, payer });
      expect(second.every((result) => result.action === "skipped_on_chain")).toBe(true);

      const report = await runAudit({ rows, payer: payer.address, rpcUrl });
      expect(report.rows.every((row) => row.status === "paid_once")).toBe(true);
      expect(report.ok).toBe(true);
    } finally {
      if (previousCap === undefined) {
        delete process.env.SOLANA_PAYOUT_SEND_HISTORY_CAP;
      } else {
        process.env.SOLANA_PAYOUT_SEND_HISTORY_CAP = previousCap;
      }
    }
  }, 1_800_000);
});

