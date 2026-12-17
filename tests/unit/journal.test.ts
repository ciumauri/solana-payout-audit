import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Journal } from "../../src/journal.js";

describe("Journal", () => {
  it("grava uma linha JSONL por evento e recupera o último por linha", () => {
    const dir = mkdtempSync(join(tmpdir(), "payout-journal-"));
    const path = join(dir, "journal.jsonl");
    const journal = new Journal(path);
    journal.append("intent", {
      runId: "run",
      rowId: "1",
      signature: "sig",
      lastValidBlockHeight: "10",
    });
    journal.append("confirmed", {
      runId: "run",
      rowId: "1",
      signature: "sig",
      lastValidBlockHeight: "10",
    });
    const text = readFileSync(path, "utf8").trim().split("\n");
    expect(text).toHaveLength(2);
    expect(journal.lastFor("run", "1")?.event).toBe("confirmed");
  });
});
