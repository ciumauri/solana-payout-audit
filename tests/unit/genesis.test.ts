import { afterEach, describe, expect, it } from "vitest";
import {
  assertDevnetGenesis,
  DEVNET_GENESIS_HASH,
  maybeTestPause,
} from "../../src/rpc.js";

function rpcWithGenesis(hash: string) {
  return {
    getGenesisHash: () => ({
      send: async () => hash,
    }),
  } as never;
}

describe("assertDevnetGenesis", () => {
  it("aceita só a constante hardcoded da devnet pública", async () => {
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

describe("maybeTestPause", () => {
  afterEach(() => {
    delete process.env.SOLANA_PAYOUT_TEST_PAUSE_AFTER_INTENT_MS;
    delete process.env.SOLANA_PAYOUT_TEST_PAUSE_AFTER_SEND_MS;
  });

  it("recusa pausa de teste fora da devnet", async () => {
    process.env.SOLANA_PAYOUT_TEST_PAUSE_AFTER_INTENT_MS = "10";
    const mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    await expect(maybeTestPause(rpcWithGenesis(mainnet), "after_intent")).rejects.toThrow(
      /send recusado/,
    );
  });

  it("aceita pausa zero ou ausente sem checar rede", async () => {
    await expect(maybeTestPause(rpcWithGenesis("anything"), "after_intent")).resolves.toBe(
      undefined,
    );
    process.env.SOLANA_PAYOUT_TEST_PAUSE_AFTER_SEND_MS = "0";
    await expect(maybeTestPause(rpcWithGenesis("anything"), "after_send")).resolves.toBe(
      undefined,
    );
  });
});
