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
  it("send → apaga journal → send de novo → audit paid_once sem duplicata", async () => {
    if (!(await isPublicDevnet())) {
      console.warn("skip: RPC não é a devnet pública");
      return;
    }
    if (!process.env.PAYER_KEYPAIR_PATH) {
      console.warn("skip: defina PAYER_KEYPAIR_PATH com SOL de devnet");
      return;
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
  }, 300_000);
});

