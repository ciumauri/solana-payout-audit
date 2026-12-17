import { auditPayouts } from "./core/audit.js";
import { createRpc, loadNormalizedHistory } from "./rpc.js";
import type { AuditReport, PayoutRow } from "./types.js";

export async function runAudit(options: {
  rows: PayoutRow[];
  payer: string;
  rpcUrl: string;
  fromSlot?: bigint;
  toSlot?: bigint;
}): Promise<AuditReport> {
  const rpc = createRpc(options.rpcUrl);
  const history = await loadNormalizedHistory(rpc, options.payer, {
    ...(options.fromSlot !== undefined ? { fromSlot: options.fromSlot } : {}),
    ...(options.toSlot !== undefined ? { toSlot: options.toSlot } : {}),
  });
  return auditPayouts(options.rows, history, options.payer);
}

export function formatAuditTable(report: AuditReport): string {
  const header = [
    "run_id",
    "row_id",
    "status",
    "signatures",
    "expected",
    "observed",
  ].join("\t");
  const lines = report.rows.map((row) =>
    [
      row.runId,
      row.rowId,
      row.status,
      row.signatures.join(",") || "-",
      row.expectedAmount,
      row.observedAmount ?? "-",
    ].join("\t"),
  );
  const extras =
    report.extras.length === 0
      ? "extras: none"
      : [
          "extras:",
          ...report.extras.map(
            (extra) =>
              `${extra.reason}\t${extra.signature}\t${extra.memo ?? "-"}`,
          ),
        ].join("\n");
  return [`payer\t${report.payer}`, header, ...lines, extras, `ok\t${report.ok}`].join(
    "\n",
  );
}
