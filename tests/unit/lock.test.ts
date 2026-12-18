import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileLock } from "../../src/lock.js";

describe("FileLock", () => {
  it("segunda instância recusa com mensagem clara", () => {
    const dir = mkdtempSync(join(tmpdir(), "payout-lock-"));
    const path = join(dir, "journal.jsonl.lock");
    const first = new FileLock(path);
    first.acquire();
    const second = new FileLock(path);
    expect(() => second.acquire()).toThrow(/outra instância já está rodando/);
    first.release();
    const third = new FileLock(path);
    expect(() => third.acquire()).not.toThrow();
    third.release();
  });
});
