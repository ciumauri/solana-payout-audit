import { address } from "@solana/kit";
import type { PayoutRow } from "./types.js";

const HEADER = ["run_id", "row_id", "recipient", "mint", "amount_base_units"];

/**
 * Max UTF-8 byte length of on-chain memo `"<run_id>/<row_id>"`.
 * Historical SPL Memo constraint (instruction data budget); we reject earlier.
 */
export const MAX_MEMO_BYTES = 566;

export class CsvValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CsvValidationError";
  }
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (ch === "," && !quoted) {
      cells.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

function requireAddress(value: string, field: string, lineNo: number): string {
  try {
    return address(value);
  } catch {
    throw new CsvValidationError(
      `linha ${lineNo}: ${field} inválido: ${value || "(vazio)"}`,
    );
  }
}

export function parsePayoutCsv(text: string): PayoutRow[] {
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    throw new CsvValidationError("CSV vazio");
  }
  const header = splitCsvLine(lines[0] ?? "").map((cell) => cell.toLowerCase());
  if (HEADER.some((name, index) => header[index] !== name) || header.length !== HEADER.length) {
    throw new CsvValidationError(
      `cabeçalho inválido; esperado ${HEADER.join(",")}`,
    );
  }

  const rows: PayoutRow[] = [];
  const seen = new Set<string>();
  for (let i = 1; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const cells = splitCsvLine(lines[i] ?? "");
    if (cells.length !== HEADER.length) {
      throw new CsvValidationError(`linha ${lineNo}: quantidade de colunas inválida`);
    }
    const runId = cells[0] ?? "";
    const rowId = cells[1] ?? "";
    const recipientRaw = cells[2] ?? "";
    const mintRaw = cells[3] ?? "";
    const amountRaw = cells[4] ?? "";
    if (!runId || !rowId) {
      throw new CsvValidationError(`linha ${lineNo}: run_id e row_id são obrigatórios`);
    }
    if (runId.includes("/") || rowId.includes("/")) {
      throw new CsvValidationError(
        `linha ${lineNo}: run_id e row_id não podem conter '/'`,
      );
    }
    const key = `${runId}/${rowId}`;
    const memoBytes = Buffer.byteLength(key, "utf8");
    if (memoBytes > MAX_MEMO_BYTES) {
      throw new CsvValidationError(
        `linha ${lineNo}: memo "${key}" tem ${memoBytes} bytes (máx. ${MAX_MEMO_BYTES})`,
      );
    }
    if (seen.has(key)) {
      throw new CsvValidationError(`linha ${lineNo}: (run_id, row_id) repetido: ${key}`);
    }
    seen.add(key);
    if (!/^-?\d+$/.test(amountRaw)) {
      throw new CsvValidationError(
        `linha ${lineNo}: amount_base_units deve ser inteiro, recebido ${amountRaw || "(vazio)"}`,
      );
    }
    const amount = BigInt(amountRaw);
    if (amount <= 0n) {
      throw new CsvValidationError(
        `linha ${lineNo}: amount_base_units deve ser positivo`,
      );
    }
    rows.push({
      runId,
      rowId,
      recipient: requireAddress(recipientRaw, "recipient", lineNo),
      mint: requireAddress(mintRaw, "mint", lineNo),
      amountBaseUnits: amount,
    });
  }
  if (rows.length === 0) {
    throw new CsvValidationError("CSV sem linhas de pagamento");
  }
  return rows;
}

export function memoFor(row: Pick<PayoutRow, "runId" | "rowId">): string {
  return `${row.runId}/${row.rowId}`;
}
