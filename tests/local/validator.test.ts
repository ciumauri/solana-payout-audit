/**
 * Integração contra validador local.
 *
 * `send` exige o genesis hash constante da:net pública e não tem flag de bypass.
 * Um solana-test-validator local tem outro genesis, então este teste é pulado
 * automaticamente fora da:net. O ensaio de crash-resume na:net cobre send +
 * reinício; os unitários cobrem a classificação da auditoria.
 *
 * Rode com `npm run test:local` se apontar SOLANA_RPC_URL para a:net (caro).
 */
import { address, generateKeyPairSigner } from "@solana/kit";
import { getAddMemoInstruction } from "@solana-program/memo";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getTransferCheckedInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { mkdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runAudit } from "../../src/audit-cmd.js";
import { airdropIfLocal, createTestMint, sendInstructions } from "../../src/chain.js";
import { createRpc, DEVNET_GENESIS_HASH } from "../../src/rpc.js";
import { sendPayouts } from "../../src/send.js";
import type { PayoutRow } from "../../src/types.js";

const rpcUrl = process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899";

async function isPublicDevnet(): Promise<boolean> {
  try {
    const genesis = String(await createRpc(rpcUrl).getGenesisHash().send());
    return genesis === DEVNET_GENESIS_HASH;
  } catch {
    return false;
  }
}

describe("local validator payout audit", () => {
  it("envia uma vez, audita paid_once e depois aponta duplicata e valor errado", async () => {
    if (!(await isPublicDevnet())) {
      console.warn(
        "skip: send exige genesis EtWTRABZ… da:net; este RPC não é a:net pública e não há bypass",
      );
      return;
    }
    mkdirSync(".local-validator", { recursive: true });
    const payer = await generateKeyPairSigner();
    const recipients = [
      await generateKeyPairSigner(),
      await generateKeyPairSigner(),
      await generateKeyPairSigner(),
    ];
    await airdropIfLocal(rpcUrl, payer, 5_000_000_000n);
    const { mint } = await createTestMint({
      rpcUrl,
      payer,
      decimals: 6,
      amount: 10_000_000n,
    });
    const rows: PayoutRow[] = recipients.map((recipient, index) => ({
      runId: "local",
      rowId: String(index + 1),
      recipient: recipient.address,
      mint,
      amountBaseUnits: 100_000n,
    }));

    const first = await sendPayouts({
      rows,
      rpcUrl,
      journalPath: ".local-validator/journal.jsonl",
      payer,
    });
    expect(first.every((result) => result.action === "sent")).toBe(true);

    const second = await sendPayouts({
      rows,
      rpcUrl,
      journalPath: ".local-validator/journal.jsonl",
      payer,
    });
    expect(second.every((result) => result.action === "skipped_confirmed")).toBe(true);

    const clean = await runAudit({
      rows,
      payer: payer.address,
      rpcUrl,
    });
    expect(clean.rows.every((row) => row.status === "paid_once")).toBe(true);

    const wrongRecipient = await generateKeyPairSigner();
    const mintAddress = address(mint);
    const [sourceAta] = await findAssociatedTokenPda({
      mint: mintAddress,
      owner: payer.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const [dupAta] = await findAssociatedTokenPda({
      mint: mintAddress,
      owner: address(rows[0]!.recipient),
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const [wrongAta] = await findAssociatedTokenPda({
      mint: mintAddress,
      owner: wrongRecipient.address,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    const createWrongAta = await getCreateAssociatedTokenIdempotentInstructionAsync({
      payer,
      ata: wrongAta,
      owner: wrongRecipient.address,
      mint: mintAddress,
    });

    await sendInstructions(rpcUrl, payer, [
      getTransferCheckedInstruction({
        source: sourceAta,
        mint: mintAddress,
        destination: dupAta,
        authority: payer,
        amount: 100_000n,
        decimals: 6,
      }),
      getAddMemoInstruction({ memo: "local/1" }),
    ]);
    await sendInstructions(rpcUrl, payer, [
      createWrongAta,
      getTransferCheckedInstruction({
        source: sourceAta,
        mint: mintAddress,
        destination: wrongAta,
        authority: payer,
        amount: 50_000n,
        decimals: 6,
      }),
      getAddMemoInstruction({ memo: "local/4" }),
    ]);

    const dirtyRows: PayoutRow[] = [
      ...rows,
      {
        runId: "local",
        rowId: "4",
        recipient: wrongRecipient.address,
        mint,
        amountBaseUnits: 100_000n,
      },
    ];
    const dirty = await runAudit({
      rows: dirtyRows,
      payer: payer.address,
      rpcUrl,
    });
    const byId = Object.fromEntries(dirty.rows.map((row) => [row.rowId, row.status]));
    expect(byId["1"]).toBe("duplicated");
    expect(byId["4"]).toBe("wrong_amount");
    expect(byId["2"]).toBe("paid_once");
    expect(byId["3"]).toBe("paid_once");
    expect(dirty.ok).toBe(false);
  }, 180_000);
});
