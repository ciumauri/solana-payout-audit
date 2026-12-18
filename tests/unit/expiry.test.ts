import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXPIRY_MARGIN_BLOCKS,
  resolveIntent,
} from "../../src/core/expiry.js";

describe("resolveIntent", () => {
  it("grava confirmed quando a assinatura está finalizada", () => {
    expect(
      resolveIntent({ found: true, finalized: true, failed: false }, 10n, 20n),
    ).toBe("confirmed");
  });

  it("grava failed quando a transação finalizou com erro", () => {
    expect(
      resolveIntent({ found: true, finalized: true, failed: true }, 10n, 20n),
    ).toBe("failed");
  });

  it("mantém pendente se a transação existe mas ainda não finalizou", () => {
    expect(
      resolveIntent({ found: true, finalized: false, failed: false }, 99n, 20n),
    ).toBe("pending");
  });

  it("não expira só porque a altura passou de lastValidBlockHeight", () => {
    expect(
      resolveIntent(
        { found: false, finalized: false, failed: false },
        21n,
        20n,
        { consecutiveNotFound: 2 },
      ),
    ).toBe("pending");
  });

  it("não expira com uma única observação não encontrada", () => {
    expect(
      resolveIntent(
        { found: false, finalized: false, failed: false },
        20n + DEFAULT_EXPIRY_MARGIN_BLOCKS + 1n,
        20n,
        { consecutiveNotFound: 1 },
      ),
    ).toBe("pending");
  });

  it("expira com margem e duas não-encontradas seguidas", () => {
    expect(
      resolveIntent(
        { found: false, finalized: false, failed: false },
        20n + DEFAULT_EXPIRY_MARGIN_BLOCKS + 1n,
        20n,
        { consecutiveNotFound: 2 },
      ),
    ).toBe("expired");
  });

  it("não expira enquanto o blockhash (+ margem) ainda vale", () => {
    expect(
      resolveIntent(
        { found: false, finalized: false, failed: false },
        20n + DEFAULT_EXPIRY_MARGIN_BLOCKS,
        20n,
        { consecutiveNotFound: 2 },
      ),
    ).toBe("pending");
  });
});
