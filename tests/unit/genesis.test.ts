import { describe, expect, it } from "vitest";
import { assertDevnetGenesis, DEVNET_GENESIS_HASH } from "../../src/rpc.js";

function rpcWithGenesis(hash: string) {
  return {
    getGenesisHash: () => ({
      send: async () => hash,
    }),
  } as never;
}

describe("assertDevnetGenesis", () => {
  it("aceita só a constante hardcoded da:net pública", async () => {
    await expect(assertDevnetGenesis(rpcWithGenesis(DEVNET_GENESIS_HASH))).resolves.toBe(
      DEVNET_GENESIS_HASH,
    );
  });

  it("recusa qualquer outro genesis hash, sem flag para contornar", async () => {
    // mainnet-beta genesis
    const mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    await expect(assertDevnetGenesis(rpcWithGenesis(mainnet))).rejects.toThrow(
      /send recusado/,
    );
    // local / random
    await expect(
      assertDevnetGenesis(rpcWithGenesis("7Fo4TFooKhtNMQqCwxjKgHZQ3Ri26FXypCGAkDvDCEZ")),
    ).rejects.toThrow(DEVNET_GENESIS_HASH);
    // env var must not bypass
    process.env.SOLANA_PAYOUT_ALLOW_LOCAL = "1";
    await expect(assertDevnetGenesis(rpcWithGenesis(mainnet))).rejects.toThrow(
      /send recusado/,
    );
    delete process.env.SOLANA_PAYOUT_ALLOW_LOCAL;
  });
});
