/**
 * Live open-intent crash drills on public devnet.
 *
 * Cut A — kill after journal `intent`, before broadcast
 *   (SOLANA_PAYOUT_TEST_PAUSE_AFTER_INTENT_MS)
 * Cut B — kill after broadcast, before journal `confirmed`
 *   (SOLANA_PAYOUT_TEST_PAUSE_AFTER_SEND_MS)
 *
 * Each cut: kill -9 when open intents > confirmed rows, resume until no pending, audit.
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
import { loadPayerFromEnv, sendPayouts, type SendResult } from "../src/send.js";
import type { PayoutRow } from "../src/types.js";

const rpcUrl = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
const outRoot = "demo-output/crash-open-intent";
const PAUSE_MS = Number(process.env.CRASH_PAUSE_MS ?? "6000");

type JournalLine = {
  event: string;
  rowId: string;
  signature: string;
  lastValidBlockHeight?: string;
};

type Cut = {
  id: "before_send" | "after_send";
  label: string;
  env: Record<string, string>;
};

const CUTS: Cut[] = [
  {
    id: "before_send",
    label: "corte A — kill entre intent e broadcast (tx nunca enviada)",
    env: {
      SOLANA_PAYOUT_TEST_PAUSE_AFTER_INTENT_MS: String(PAUSE_MS),
      SOLANA_PAYOUT_TEST_PAUSE_AFTER_SEND_MS: "0",
    },
  },
  {
    id: "after_send",
    label: "corte B — kill entre broadcast e confirmed (tx já enviada)",
    env: {
      SOLANA_PAYOUT_TEST_PAUSE_AFTER_INTENT_MS: "0",
      SOLANA_PAYOUT_TEST_PAUSE_AFTER_SEND_MS: String(PAUSE_MS),
    },
  },
];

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

function journalEvents(path: string): JournalLine[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as JournalLine);
}

function openIntentSnapshot(path: string): {
  lines: JournalLine[];
  open: JournalLine[];
  confirmedCount: number;
  intentCount: number;
} {
  const lines = journalEvents(path);
  const lastByRow = new Map<string, JournalLine>();
  for (const line of lines) {
    lastByRow.set(line.rowId, line);
  }
  const open = [...lastByRow.values()].filter((line) => line.event === "intent");
  const confirmedCount = [...lastByRow.values()].filter(
    (line) => line.event === "confirmed",
  ).length;
  const intentCount = lines.filter((line) => line.event === "intent").length;
  return { lines, open, confirmedCount, intentCount };
}

async function waitForOpenIntent(path: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const snap = openIntentSnapshot(path);
    if (snap.open.length >= 1) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error("timeout esperando intent sem confirmed no journal");
    }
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
    const roundStarted = Date.now();
    const results = await sendPayouts({
      rows,
      rpcUrl,
      journalPath,
      payer,
    });
    const ms = Date.now() - roundStarted;
    rounds.push({ ms, results });
    const pending = results.filter((r) => r.action === "pending");
    console.log(
      `resume round ${attempt}: ${results.map((r) => `${r.rowId}:${r.action}`).join(", ")} (${ms}ms)`,
    );
    if (pending.length === 0) {
      return { rounds, totalMs: Date.now() - started };
    }
    console.log(
      `ainda pendente: ${pending.map((r) => r.rowId).join(",")} — aguardando expiração do blockhash…`,
    );
    await sleep(15_000);
  }
  throw new Error("ainda há pending após várias rodadas de resume");
}

async function runCut(
  cut: Cut,
  payer: Awaited<ReturnType<typeof loadPayerFromEnv>>,
): Promise<void> {
  const outDir = `${outRoot}/${cut.id}`;
  mkdirSync(outDir, { recursive: true });
  const csvPath = `${outDir}/payouts-20.csv`;
  const journalPath = `${outDir}/journal.jsonl`;
  const crashJournalPath = `${outDir}/journal-at-crash.jsonl`;
  const childLogPath = `${outDir}/child-send.log`;
  const reportPath = `${outDir}/report.txt`;

  console.log(`\n======== ${cut.label} ========`);
  console.log("--- creating test mint ---");
  const { mint } = await createTestMint({
    rpcUrl,
    payer,
    decimals: 6,
    amount: 5_000_000n,
  });
  writeFileSync(`${outDir}/mint.txt`, `${mint}\n`);
  console.log(`mint ${mint}`);
  console.log("--- cooldown 15s after mint ---");
  await sleep(15_000);

  const recipients = await Promise.all(
    Array.from({ length: 20 }, () => generateKeyPairSigner()),
  );
  const runId = `${cut.id}-${Date.now()}`;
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
  console.log(`csv ${csvPath}`);
  console.log(`journal ${journalPath}`);
  console.log(`pause env ${JSON.stringify(cut.env)}`);
  console.log("--- starting send (kill -9 on first open intent) ---");

  const logFd = openSync(childLogPath, "a");
  const tsxBin = `${process.cwd()}/node_modules/.bin/tsx`;
  const child = spawn(
    tsxBin,
    ["src/cli.ts", "send", "--csv", csvPath, "--journal", journalPath, "--rpc", rpcUrl],
    {
      cwd: process.cwd(),
      env: { ...process.env, ...cut.env },
      stdio: ["ignore", logFd, logFd],
      detached: false,
    },
  );

  const watcher = watch(journalPath, () => {
    // fs events wake the poller indirectly
  });

  let killed = false;
  try {
    await waitForOpenIntent(journalPath, 180_000);
    if (child.pid) {
      killed = true;
      console.log(`--- kill -9 pid=${child.pid} (open intent detected) ---`);
      killTree(child.pid);
    }
  } finally {
    watcher.close();
  }

  await new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    child.on("exit", () => resolve());
    setTimeout(() => {
      if (child.pid) killTree(child.pid);
      resolve();
    }, 3_000);
  });
  console.log(
    `--- child exited code=${child.exitCode} signal=${child.signalCode} killed=${killed} ---`,
  );
  if (!killed) {
    throw new Error(`${cut.id}: send terminou antes do kill`);
  }

  await sleep(200);
  const crashRaw = readFileSync(journalPath, "utf8");
  writeFileSync(crashJournalPath, crashRaw);
  const crash = openIntentSnapshot(journalPath);
  console.log("--- journal at crash ---");
  console.log(crashRaw.trim() || "(empty)");
  console.log(
    `open intents: ${crash.open.length} (rows ${crash.open.map((l) => l.rowId).join(",") || "-"})`,
  );
  console.log(`confirmed at crash: ${crash.confirmedCount}`);
  if (crash.open.length < 1) {
    throw new Error(`${cut.id}: kill sem intent aberto — janela perdida`);
  }

  console.log("--- resume until no pending ---");
  const resume = await resumeUntilDone(rows, journalPath, payer);
  const openRowIds = new Set(crash.open.map((l) => l.rowId));
  const decisions: string[] = [];
  for (const rowId of openRowIds) {
    for (const round of resume.rounds) {
      const hit = round.results.find((r) => r.rowId === rowId);
      if (hit && hit.action !== "skipped_confirmed") {
        decisions.push(
          `row ${rowId}: first non-skip action=${hit.action} sig=${hit.signature ?? "-"} roundMs=${round.ms}`,
        );
        break;
      }
      if (hit?.action === "skipped_confirmed") {
        decisions.push(
          `row ${rowId}: already confirmed before resume? action=${hit.action}`,
        );
        break;
      }
    }
  }
  console.log("--- open-row decisions ---");
  for (const line of decisions) {
    console.log(line);
  }
  console.log(`resume totalMs=${resume.totalMs} rounds=${resume.rounds.length}`);

  console.log("--- audit ---");
  const report = await runAudit({ rows, payer: payer.address, rpcUrl });
  console.log(formatAuditTable(report));
  writeFileSync(`${outDir}/audit.json`, `${JSON.stringify(report, null, 2)}\n`);

  const reportText = [
    cut.label,
    `mint ${mint}`,
    `runId ${runId}`,
    `pause ${JSON.stringify(cut.env)}`,
    "--- journal at crash ---",
    crashRaw.trim(),
    `open_intents=${crash.open.length}`,
    `confirmed_at_crash=${crash.confirmedCount}`,
    "--- open-row decisions ---",
    ...decisions,
    `resume_total_ms=${resume.totalMs}`,
    `resume_rounds=${resume.rounds.length}`,
    ...resume.rounds.flatMap((round, i) => [
      `round_${i + 1}_ms=${round.ms}`,
      `round_${i + 1}=${round.results.map((r) => `${r.rowId}:${r.action}`).join(",")}`,
    ]),
    `audit_ok=${report.ok}`,
    `paid_once=${report.rows.filter((r) => r.status === "paid_once").length}`,
    `extras=${report.extras.length}`,
  ].join("\n");
  writeFileSync(reportPath, `${reportText}\n`);

  const bad = report.rows.filter((row) => row.status !== "paid_once");
  if (bad.length > 0 || report.extras.length > 0 || !report.ok) {
    console.error("FAIL journal completo:");
    console.error(readFileSync(journalPath, "utf8"));
    throw new Error(
      `${cut.id} FAIL: ${bad.map((r) => `${r.rowId}:${r.status}`).join(", ") || "extras"}`,
    );
  }
  console.log(`PASS ${cut.id}: 20 paid_once, extras none`);
}

async function main(): Promise<void> {
  mkdirSync(outRoot, { recursive: true });
  const payer = await loadPayerFromEnv();
  const only = process.env.CRASH_CUT?.trim();
  const cuts = only ? CUTS.filter((c) => c.id === only) : CUTS;
  if (cuts.length === 0) {
    throw new Error(`CRASH_CUT inválido: ${only}`);
  }
  for (const cut of cuts) {
    await runCut(cut, payer);
    console.log("--- cooldown 20s between cuts ---");
    await sleep(20_000);
  }
  console.log("PASS all open-intent cuts");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
