/**
 * Live crash-resume drill on public devnet.
 * Starts send on a 20-row CSV, kill -9 after the first journal `confirmed`,
 * snapshots the journal, resumes send, then audits.
 */
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  watch,
  writeFileSync,
} from "node:fs";
import { execSync, spawn } from "node:child_process";
import { generateKeyPairSigner } from "@solana/kit";
import { formatAuditTable, runAudit } from "../src/audit-cmd.js";
import { createTestMint } from "../src/chain.js";
import { loadPayerFromEnv, sendPayouts } from "../src/send.js";
import type { PayoutRow } from "../src/types.js";

const rpcUrl = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
const outDir = "demo-output/crash-resume";
const csvPath = `${outDir}/payouts-20.csv`;
const journalPath = `${outDir}/journal.jsonl`;
const crashJournalPath = `${outDir}/journal-at-crash.jsonl`;
const mintPath = `${outDir}/mint.txt`;
const childLogPath = `${outDir}/child-send.log`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function killTree(pid: number): void {
  try {
    const kids = execSync(`pgrep -P ${pid}`, { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean);
    for (const kid of kids) {
      killTree(Number(kid));
    }
  } catch {
    // no children
  }
  try {
    process.kill(pid, 9);
  } catch {
    // already gone
  }
}

function journalEvents(path: string): Array<{ event: string; rowId: string; signature: string }> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map(
      (line) =>
        JSON.parse(line) as {
          event: string;
          rowId: string;
          signature: string;
        },
    );
}

async function waitForFirstConfirmed(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const confirmed = journalEvents(path).filter((line) => line.event === "confirmed");
    if (confirmed.length >= 1) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error("timeout esperando primeiro confirmed no journal");
    }
    await sleep(50);
  }
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  const payer = await loadPayerFromEnv();

  let mint = process.env.CRASH_MINT?.trim() || "";
  if (!mint) {
    console.log("--- creating test mint (HTTP confirm) ---");
    const created = await createTestMint({
      rpcUrl,
      payer,
      decimals: 6,
      amount: 5_000_000n,
    });
    mint = created.mint;
    writeFileSync(mintPath, `${mint}\n`);
    console.log(`mint ${mint}`);
    console.log("--- cooldown 20s after mint (RPC rate limit) ---");
    await sleep(20_000);
  } else {
    console.log(`using CRASH_MINT ${mint}`);
    writeFileSync(mintPath, `${mint}\n`);
    await sleep(5_000);
  }

  const recipients = await Promise.all(
    Array.from({ length: 20 }, () => generateKeyPairSigner()),
  );
  const runId = `crash-${Date.now()}`;
  const rows: PayoutRow[] = recipients.map((recipient, index) => ({
    runId,
    rowId: String(index + 1),
    recipient: recipient.address,
    mint,
    amountBaseUnits: 10_000n,
  }));
  writeFileSync(
    csvPath,
    [
      "run_id,row_id,recipient,mint,amount_base_units",
      ...rows.map(
        (row) =>
          `${row.runId},${row.rowId},${row.recipient},${row.mint},${row.amountBaseUnits}`,
      ),
    ].join("\n") + "\n",
  );
  writeFileSync(journalPath, "");
  writeFileSync(childLogPath, "");

  console.log(`payer ${payer.address}`);
  console.log(`mint ${mint}`);
  console.log(`csv ${csvPath}`);
  console.log(`journal ${journalPath}`);
  console.log("--- starting send (kill -9 after first journal confirmed) ---");

  const logFd = openSync(childLogPath, "a");
  const tsxBin = `${process.cwd()}/node_modules/.bin/tsx`;
  const child = spawn(
    tsxBin,
    ["src/cli.ts", "send", "--csv", csvPath, "--journal", journalPath, "--rpc", rpcUrl],
    {
      cwd: process.cwd(),
      env: process.env,
      stdio: ["ignore", logFd, logFd],
      detached: false,
    },
  );

  const watcher = watch(journalPath, () => {
    // wake poll loop via fs events; waitForFirstConfirmed also polls
  });

  let killed = false;
  try {
    await waitForFirstConfirmed(journalPath, 180_000);
    if (child.pid) {
      killed = true;
      console.log(`--- kill -9 pid=${child.pid} after first confirmed ---`);
      killTree(child.pid);
    }
  } finally {
    watcher.close();
  }

  const exitCode: number | null = await new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.on("exit", (code) => resolve(code));
    setTimeout(() => {
      if (child.pid) killTree(child.pid);
      resolve(child.exitCode);
    }, 5_000);
  });
  console.log(`--- child exited code=${exitCode} signal=${child.signalCode} killed=${killed} ---`);
  if (!killed) {
    throw new Error("send finished before kill; widen CSV or kill sooner");
  }

  await sleep(300);
  // Snapshot immediately — may include a racing intent after confirmed.
  const crashJournal = readFileSync(journalPath, "utf8");
  writeFileSync(crashJournalPath, crashJournal);
  const crashLines = journalEvents(journalPath);
  const lastByRow = new Map<string, (typeof crashLines)[number]>();
  for (const line of crashLines) {
    lastByRow.set(line.rowId, line);
  }
  const openIntents = [...lastByRow.values()].filter((line) => line.event === "intent");
  const confirmedRows = [...lastByRow.values()].filter((line) => line.event === "confirmed");
  console.log("--- journal at crash ---");
  console.log(crashJournal || "(empty)");
  console.log(`confirmed rows at crash: ${confirmedRows.length}`);
  console.log(
    `open intents without confirmed: ${openIntents.length} -> ${
      openIntents.map((line) => line.rowId).join(",") || "-"
    }`,
  );
  console.log("--- child log (tail) ---");
  const childLog = readFileSync(childLogPath, "utf8").trim().split("\n");
  console.log(childLog.slice(-15).join("\n") || "(empty)");

  if (confirmedRows.length >= 20) {
    throw new Error(
      "kill chegou tarde demais: as 20 linhas já estavam confirmed; abortando para repetir",
    );
  }

  console.log("--- resume send ---");
  const resume = await sendPayouts({
    rows,
    rpcUrl,
    journalPath,
    payer,
  });
  for (const result of resume) {
    console.log(
      `${result.runId}/${result.rowId}\t${result.action}\t${result.signature ?? "-"}`,
    );
  }
  writeFileSync(
    `${outDir}/resume.txt`,
    resume.map((r) => `${r.rowId}\t${r.action}\t${r.signature ?? "-"}`).join("\n") + "\n",
  );

  console.log("--- audit ---");
  const report = await runAudit({ rows, payer: payer.address, rpcUrl });
  console.log(formatAuditTable(report));
  writeFileSync(`${outDir}/audit.json`, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(`${outDir}/run-summary.txt`, [
    `confirmed_at_crash=${confirmedRows.length}`,
    `open_intents_at_crash=${openIntents.length}`,
    `open_intent_rows=${openIntents.map((l) => l.rowId).join(",") || "-"}`,
    `resume_actions=${resume.map((r) => `${r.rowId}:${r.action}`).join(",")}`,
    `audit_ok=${report.ok}`,
  ].join("\n") + "\n");

  const bad = report.rows.filter((row) => row.status !== "paid_once");
  if (bad.length > 0 || report.extras.length > 0 || !report.ok) {
    console.error("FAIL statuses:", bad.map((row) => `${row.rowId}:${row.status}`).join(", "));
    process.exitCode = 1;
    return;
  }
  console.log("PASS crash-resume: 20 paid_once, extras none");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
