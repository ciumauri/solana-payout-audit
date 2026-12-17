import { mkdirSync, writeFileSync } from "node:fs";
import { generateKeyPairSigner, lamports } from "@solana/kit";
import { formatAuditTable, runAudit } from "./audit-cmd.js";
import { airdropIfLocal, createTestMint, waitForBalance } from "./chain.js";
import { createRpc } from "./rpc.js";
import { extractBytes } from "./keypair.js";
import { loadPayerFromEnv, sendPayouts } from "./send.js";
import type { PayoutRow } from "./types.js";

const EXPLORER = "https://explorer.solana.com";

function explorerTx(signature: string, cluster: string): string {
  const suffix = cluster === "mainnet-beta" ? "" : `?cluster=${cluster}`;
  return `${EXPLORER}/tx/${signature}${suffix}`;
}

async function keypairFile(
  path: string,
  signer: Awaited<ReturnType<typeof generateKeyPairSigner>>,
): Promise<void> {
  writeFileSync(path, `${JSON.stringify(Array.from(await extractBytes(signer)))}\n`, {
    mode: 0o600,
  });
}

async function main(): Promise<void> {
  const rpcUrl = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
  const cluster = rpcUrl.includes("devnet") ? "devnet" : "custom";
  mkdirSync(".keys", { recursive: true });
  mkdirSync("demo-output", { recursive: true });

  const payer = process.env.PAYER_KEYPAIR_PATH
    ? await loadPayerFromEnv()
    : await generateKeyPairSigner(true);
  if (!process.env.PAYER_KEYPAIR_PATH) {
    await keypairFile(".keys/demo-payer.json", payer);
    process.env.PAYER_KEYPAIR_PATH = ".keys/demo-payer.json";
  }

  await airdropIfLocal(rpcUrl, payer, 2_000_000_000n);
  const rpc = createRpc(rpcUrl);
  await waitForBalance(rpc, payer.address, lamports(50_000_000n));

  const recipients = [
    await generateKeyPairSigner(true),
    await generateKeyPairSigner(true),
    await generateKeyPairSigner(true),
  ];
  for (const [index, recipient] of recipients.entries()) {
    await keypairFile(`.keys/demo-recipient-${index + 1}.json`, recipient);
  }

  const { mint } = await createTestMint({
    rpcUrl,
    payer,
    decimals: 6,
    amount: 3_000_000n,
  });

  const runId = `demo-${Date.now()}`;
  const rows: PayoutRow[] = recipients.map((recipient, index) => ({
    runId,
    rowId: `r${index + 1}`,
    recipient: recipient.address,
    mint,
    amountBaseUnits: BigInt((index + 1) * 100_000),
  }));
  const csv = [
    "run_id,row_id,recipient,mint,amount_base_units",
    ...rows.map(
      (row) =>
        `${row.runId},${row.rowId},${row.recipient},${row.mint},${row.amountBaseUnits.toString()}`,
    ),
  ].join("\n");
  writeFileSync("demo-output/payouts.csv", `${csv}\n`);

  const sendResults = await sendPayouts({
    rows,
    rpcUrl,
    journalPath: "demo-output/journal.jsonl",
    payer,
  });
  const report = await runAudit({
    rows,
    payer: payer.address,
    rpcUrl,
  });
  writeFileSync("demo-output/audit.json", `${JSON.stringify(report, null, 2)}\n`);

  const lines = [
    `payer ${payer.address}`,
    `mint ${mint}`,
    `csv demo-output/payouts.csv`,
    ...sendResults.map(
      (result) =>
        `${result.runId}/${result.rowId} ${result.action} ${result.signature ? explorerTx(result.signature, cluster) : "-"}`,
    ),
    formatAuditTable(report),
    `ok ${report.ok}`,
  ];
  const output = `${lines.join("\n")}\n`;
  writeFileSync("demo-output/demo.txt", output);
  process.stdout.write(output);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
