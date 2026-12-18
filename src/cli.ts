#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { parsePayoutCsv } from "./csv.js";
import { formatAuditTable, runAudit } from "./audit-cmd.js";
import { loadPayerFromEnv, sendPayouts, unpaidResults } from "./send.js";

function usage(): never {
  console.error(`uso:
  send --csv arquivo.csv [--rpc URL] [--journal journal.jsonl]
  audit --csv arquivo.csv --payer ENDERECO [--rpc URL] [--json saida.json] [--from-slot N] [--to-slot N]`);
  process.exit(2);
}

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command !== "send" && command !== "audit") {
    usage();
  }
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      csv: { type: "string" },
      rpc: { type: "string" },
      journal: { type: "string" },
      payer: { type: "string" },
      json: { type: "string" },
      "from-slot": { type: "string" },
      "to-slot": { type: "string" },
    },
  });
  if (!values.csv) {
    usage();
  }
  const rows = parsePayoutCsv(readFileSync(values.csv, "utf8"));
  const rpcUrl = values.rpc ?? process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";

  if (command === "send") {
    const payer = await loadPayerFromEnv();
    const journalPath = values.journal ?? process.env.JOURNAL_PATH ?? "journal.jsonl";
    const results = await sendPayouts({
      rows,
      rpcUrl,
      journalPath,
      payer,
    });
    for (const result of results) {
      console.log(
        `${result.runId}/${result.rowId}\t${result.action}\t${result.signature ?? "-"}${
          result.error ? `\t${result.error}` : ""
        }`,
      );
    }
    const unpaid = unpaidResults(results);
    if (unpaid.length > 0) {
      console.error(
        `linhas não pagas: ${unpaid.map((r) => `${r.runId}/${r.rowId}:${r.action}`).join(", ")}`,
      );
      process.exitCode = unpaid.some((r) => r.action === "pending") ? 3 : 1;
    }
    return;
  }

  if (!values.payer) {
    usage();
  }
  const report = await runAudit({
    rows,
    payer: values.payer,
    rpcUrl,
    ...(values["from-slot"] ? { fromSlot: BigInt(values["from-slot"]) } : {}),
    ...(values["to-slot"] ? { toSlot: BigInt(values["to-slot"]) } : {}),
  });
  console.log(formatAuditTable(report));
  if (values.json) {
    writeFileSync(values.json, `${JSON.stringify(report, null, 2)}\n`);
  } else {
    writeFileSync("audit.json", `${JSON.stringify(report, null, 2)}\n`);
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
