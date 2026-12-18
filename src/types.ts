export type PayoutRow = {
  runId: string;
  rowId: string;
  recipient: string;
  mint: string;
  amountBaseUnits: bigint;
};

export type TokenDelta = {
  owner: string;
  mint: string;
  delta: bigint;
};

export type NormalizedTx = {
  signature: string;
  finalized: boolean;
  failed: boolean;
  memos: string[];
  tokenDeltas: TokenDelta[];
  slot: bigint | null;
  blockTime: number | null;
  /** True when getTransaction returned nothing; send must not treat as unpaid. */
  unavailable?: boolean;
};

export type AuditStatus =
  | "paid_once"
  | "missing"
  | "duplicated"
  | "wrong_amount"
  | "wrong_recipient"
  | "wrong_mint"
  | "pending";

export type RowAudit = {
  runId: string;
  rowId: string;
  status: AuditStatus;
  signatures: string[];
  expectedAmount: string;
  observedAmount: string | null;
  expectedRecipient: string;
  observedRecipient: string | null;
  expectedMint: string;
  observedMint: string | null;
};

export type ExtraTransfer = {
  signature: string;
  memo: string | null;
  reason: "run_id_not_in_csv" | "no_memo" | "memo_not_from_payer";
};

export type AuditReport = {
  payer: string;
  rows: RowAudit[];
  extras: ExtraTransfer[];
  ok: boolean;
};

export type IntentResolution = "confirmed" | "failed" | "expired" | "pending";

export type SignatureObservation = {
  found: boolean;
  finalized: boolean;
  failed: boolean;
};

export type JournalEventName = "intent" | "confirmed" | "expired" | "failed";

export type JournalEvent = {
  ts: string;
  event: JournalEventName;
  runId: string;
  rowId: string;
  signature: string;
  lastValidBlockHeight: string;
  error?: string;
};
