/**
 * Re-run demo (3 rows) + both open-intent crash cuts on:net with one shared mint.
 * Cut B reuses cut A recipients so ATAs already exist (saves rent under tight SOL).
 */
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { execSync, spawn } from "node:child_process";
import { generateKeyPairSigner } from "@solana/kit";
import { formatAuditTable, runAudit } from "../src/audit-cmd.js";
import { createTestMint } from "../src/chain.js";
import { loadPayerFromEnv, sendPayouts, type SendResult } from "../src/send.js";
import type { PayoutRow } from "../src/types.js";

const rpcUrl = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
const outRoot = "demo-output";
const PAUSE_MS = Number(process.env.CRASH_PAUSE_MS ?? "7000");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function killTree(pid: number): void {
  try {
    const kids = execSync(`pgrep -P ${pid}`, { encoding: "utf8" })
      .trim()
      .split("\n")
      .filter(Boolean);
    for (const kid of kids) killTree(Number(kid));
  } catch {
    // none
  }
  try {
    process.kill(pid, 9);
  } catch {
    // gone
  }
}

type JournalLine = { event: string; rowId: string; signature: string };

function journalEvents(path: string): JournalLine[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as JournalLine);
}

function openIntents(path: string): JournalLine[] {
  const last = new Map<string, JournalLine>();
  for (const line of journalEvents(path)) last.set(line.rowId, line);
  return [...last.values()].filter((l) => l.event === "intent");
}

async function waitOpenIntent(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (openIntents(path).length >= 1) return;
    if (Date.now() > deadline) throw new Error("timeout open intent");
    await sleep(40);
  }
}

async function resumeUntilDone(
  rows: PayoutRow[],
  journalPath: string,
  payer: Awaited<ReturnType<typeof loadPayerFromEnv>>,
): Promise<{ rounds: Array<{ ms: number; results: SendResult[] }>; totalMs: number }> {
  const started = Date.now();
  const rounds: Array<{ ms: number; results: SendResult[] }> = [];
  for (let attempt = 1; attempt <= 40; attempt += 1) {
    const t0 = Date.now();
    const results = await sendPayouts({ rows, rpcUrl, journalPath, payer });
    rounds.push({ ms: Date.now() - t0, results });
    console.log(
      `resume round ${attempt}: ${results.map((r) => `${r.rowId}:${r.action}`).join(", ")}`,
    );
    if (!results.some((r) => r.action === "pending")) {
      return { rounds, totalMs: Date.now() - started };
    }
    await sleep(15_000);
  }
  throw new Error("pending remaining");
}

async function runCut(options: {
  id: "before_send" | "after_send";
  label: string;
  env: Record<string, string>;
  payer: Awaited<ReturnType<typeof loadPayerFromEnv>>;
  mint: string;
  recipients: string[];
}): Promise<string> {
  const outDir = `${outRoot}/crash-open-intent/${options.id}`;
  mkdirSync(outDir, { recursive: true });
  const csvPath = `${outDir}/payouts-20.csv`;
  const journalPath = `${outDir}/journal.jsonl`;
  const crashJournalPath = `${outDir}/journal-at-crash.jsonl`;
  const childLogPath = `${outDir}/child-send.log`;
  const runId = `${options.id}-${Date.now()}`;
  const rows: PayoutRow[] = options.recipients.map((recipient, index) => ({
    runId,
    rowId: String(index + 1),
    recipient,
    mint: options.mint,
    amountBaseUnits: 10_000n,
  }));
  writeFileSync(
    csvPath,
    [
      "run_id,row_id,recipient,mint,amount_base_units",
      ...rows.map(
        (r) => `${r.runId},${r.rowId},${r.recipient},${r.mint},${r.amountBaseUnits}`,
      ),
    ].join("\n") + "\n",
  );
  writeFileSync(journalPath, "");
  writeFileSync(childLogPath, "");

  console.log(`\n======== ${options.label} ========`);
  console.log(`pause ${JSON.stringify(options.env)}`);

  const logFd = openSync(childLogPath, "a");
  const child = spawn(
    `${process.cwd()}/node_modules/.bin/tsx`,
    ["src/cli.ts", "send", "--csv", csvPath, "--journal", journalPath, "--rpc", rpcUrl],
    {
      cwd: process.cwd(),
      env: { ...process.env, ...options.env },
      stdio: ["ignore", logFd, logFd],
    },
  );
  const watcher = watch(journalPath, () => undefined);
  try {
    await waitOpenIntent(journalPath, 180_000);
    if (!child.pid) throw new Error("no child pid");
    console.log(`--- kill -9 pid=${child.pid} ---`);
    killTree(child.pid);
  } finally {
    watcher.close();
  }
  await new Promise<void>((resolve) => {
    child.on("exit", () => resolve());
    setTimeout(() => {
      if (child.pid) killTree(child.pid);
      resolve();
    }, 3_000);
  });

  await sleep(200);
  const crashRaw = readFileSync(journalPath, "utf8");
  writeFileSync(crashJournalPath, crashRaw);
  const opens = openIntents(journalPath);
  console.log("--- journal at crash ---");
  console.log(crashRaw.trim());
  console.log(`open_intents=${opens.length}`);
  if (opens.length < 1) throw new Error(`${options.id}: no open intent`);

  const resume = await resumeUntilDone(rows, journalPath, options.payer);
  const openId = opens[0]!.rowId;
  let decision = "";
  for (const round of resume.rounds) {
    const hit = round.results.find((r) => r.rowId === openId);
    if (hit && hit.action !== "skipped_confirmed") {
      decision = `row ${openId}: action=${hit.action} sig=${hit.signature ?? "-"} roundMs=${round.ms}`;
      break;
    }
  }
  console.log("--- open-row decision ---");
  console.log(decision);

  const report = await runAudit({ rows, payer: options.payer.address, rpcUrl });
  console.log(formatAuditTable(report));
  writeFileSync(`${outDir}/audit.json`, `${JSON.stringify(report, null, 2)}\n`);
  const reportText = [
    options.label,
    `mint ${options.mint}`,
    `runId ${runId}`,
    `pause ${JSON.stringify(options.env)}`,
    "--- journal at crash ---",
    crashRaw.trim(),
    `open_intents=${opens.length}`,
    "--- open-row decision ---",
    decision,
    `resume_total_ms=${resume.totalMs}`,
    `round_1=${resume.rounds[0]?.results.map((r) => `${r.rowId}:${r.action}`).join(",")}`,
    `audit_ok=${report.ok}`,
    `paid_once=${report.rows.filter((r) => r.status === "paid_once").length}`,
  ].join("\n");
  writeFileSync(`${outDir}/report.txt`, `${reportText}\n`);

  const bad = report.rows.filter((r) => r.status !== "paid_once");
  if (bad.length || report.extras.length || !report.ok) {
    throw new Error(`${options.id} FAIL ${bad.map((b) => `${b.rowId}:${b.status}`).join(",")}`);
  }
  console.log(`PASS ${options.id}`);
  return reportText;
}

async function main(): Promise<void> {
  mkdirSync(outRoot, { recursive: true });
  mkdirSync(`${outRoot}/crash-open-intent`, { recursive: true });
  const payer = await loadPayerFromEnv();
  console.log(`payer ${payer.address}`);

  console.log("--- shared mint ---");
  const { mint } = await createTestMint({
    rpcUrl,
    payer,
    decimals: 6,
    amount: 10_000_000n,
  });
  console.log(`mint ${mint}`);
  await sleep(15_000);

  // --- demo 3 rows ---
  const demoRecipients = await Promise.all(
    Array.from({ length: 3 }, () => generateKeyPairSigner()),
  );
  const demoRun = `demo-${Date.now()}`;
  const demoRows: PayoutRow[] = demoRecipients.map((r, i) => ({
    runId: demoRun,
    rowId: `r${i + 1}`,
    recipient: r.address,
    mint,
    amountBaseUnits: BigInt((i + 1) * 100_000),
  }));
  const demoCsv = `${outRoot}/payouts.csv`;
  const demoJournal = `${outRoot}/journal.jsonl`;
  writeFileSync(
    demoCsv,
    [
      "run_id,row_id,recipient,mint,amount_base_units",
      ...demoRows.map(
        (r) => `${r.runId},${r.rowId},${r.recipient},${r.mint},${r.amountBaseUnits}`,
      ),
    ].join("\n") + "\n",
  );
  if (existsSync(demoJournal)) unlinkSync(demoJournal);
  writeFileSync(demoJournal, "");
  console.log("\n======== demo 3 rows ========");
  const demoSend = await sendPayouts({
    rows: demoRows,
    rpcUrl,
    journalPath: demoJournal,
    payer,
  });
  const demoLines = demoSend.map(
    (r) =>
      `${r.runId}/${r.rowId}\t${r.action}\thttps://explorer.solana.com/tx/${r.signature}?cluster=devnet`,
  );
  console.log(demoLines.join("\n"));
  const demoAudit = await runAudit({ rows: demoRows, payer: payer.address, rpcUrl });
  console.log(formatAuditTable(demoAudit));
  if (!demoAudit.ok) throw new Error("demo audit failed");
  const demoTxt = [
    `payer ${payer.address}`,
    `mint ${mint}`,
    `csv ${demoCsv}`,
    ...demoLines,
    formatAuditTable(demoAudit),
  ].join("\n");
  writeFileSync(`${outRoot}/demo.txt`, `${demoTxt}\n`);
  writeFileSync(`${outRoot}/audit.json`, `${JSON.stringify(demoAudit, null, 2)}\n`);
  console.log("PASS demo");
  await sleep(10_000);

  const crashRecipients = await Promise.all(
    Array.from({ length: 20 }, () => generateKeyPairSigner()),
  );
  const recipientAddrs = crashRecipients.map((r) => r.address);
  writeFileSync(
    `${outRoot}/crash-open-intent/recipients.json`,
    `${JSON.stringify(recipientAddrs, null, 2)}\n`,
  );

  const cutA = await runCut({
    id: "before_send",
    label: "corte A — kill entre intent e broadcast",
    env: {
      SOLANA_PAYOUT_TEST_PAUSE_AFTER_INTENT_MS: String(PAUSE_MS),
      SOLANA_PAYOUT_TEST_PAUSE_AFTER_SEND_MS: "0",
    },
    payer,
    mint,
    recipients: recipientAddrs,
  });
  await sleep(15_000);

  const cutB = await runCut({
    id: "after_send",
    label: "corte B — kill entre broadcast e confirmed",
    env: {
      SOLANA_PAYOUT_TEST_PAUSE_AFTER_INTENT_MS: "0",
      SOLANA_PAYOUT_TEST_PAUSE_AFTER_SEND_MS: String(PAUSE_MS),
    },
    payer,
    mint,
    recipients: recipientAddrs,
  });

  writeFileSync(
    `${outRoot}/re-demo-summary.txt`,
    ["=== DEMO ===", demoTxt, "", "=== CUT A ===", cutA, "", "=== CUT B ===", cutB].join(
      "\n",
    ) + "\n",
  );
  console.log("PASS re-demo-devnet");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
