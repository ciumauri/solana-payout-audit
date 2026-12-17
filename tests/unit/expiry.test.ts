import { describe, expect, it } from "vitest";
import { resolveIntent } from "../../src/core/expiry.js";

describe("resolveIntent", () => {
  it("grava confirmed quando a assinatura está finalizada", () => {
    expect(
      resolveIntent(
        { found: true, finalized: true, failed: false },
        10n,
        20n,
      ),
    ).toBe("confirmed");
  });

  it("grava failed quando a transação finalizou com erro", () => {
    expect(
      resolveIntent(
        { found: true, finalized: true, failed: true },
        10n,
        20n,
      ),
    ).toBe("failed");
  });

  it("mantém pendente se a transação existe mas ainda não finalizou", () => {
    expect(
      resolveIntent(
        { found: true, finalized: false, failed: false },
        99n,
        20n,
      ),
    ).toBe("pending");
  });

  it("expira só quando não encontrada e a altura passou de lastValidBlockHeight", () => {
    expect(
      resolveIntent(
        { found: false, finalized: false, failed: false },
        21n,
        20n,
      ),
    ).toBe("expired");
  });

  it("não expira enquanto o blockhash ainda vale", () => {
    expect(
      resolveIntent(
        { found: false, finalized: false, failed: false },
        20n,
        20n,
      ),
    ).toBe("pending");
  });
});
