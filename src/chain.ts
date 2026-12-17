import {
  appendTransactionMessageInstructions,
  assertIsTransactionWithBlockhashLifetime,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  generateKeyPairSigner,
  getSignatureFromTransaction,
  lamports,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getInitializeMint2Instruction,
  getMintSize,
  getMintToInstruction,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import { createRpc, withBackoff, type SolanaRpc } from "./rpc.js";

function websocketUrl(rpcUrl: string): string {
  const url = new URL(rpcUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  if (url.port === "8899") {
    url.port = "8900";
  }
  return url.toString();
}

export async function sendInstructions(
  rpcUrl: string,
  payer: KeyPairSigner,
  instructions: Instruction[],
): Promise<string> {
  const rpc = createRpc(rpcUrl);
  const latest = await withBackoff(() =>
    rpc.getLatestBlockhash({ commitment: "finalized" }).send(),
  );
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (tx) => setTransactionMessageFeePayerSigner(payer, tx),
    (tx) => setTransactionMessageLifetimeUsingBlockhash(latest.value, tx),
    (tx) => appendTransactionMessageInstructions(instructions, tx),
  );
  const transaction = await signTransactionMessageWithSigners(message);
  assertIsTransactionWithBlockhashLifetime(transaction);
  const sendAndConfirm = sendAndConfirmTransactionFactory({
    rpc,
    rpcSubscriptions: createSolanaRpcSubscriptions(websocketUrl(rpcUrl)),
  });
  await sendAndConfirm(transaction, { commitment: "finalized" });
  return String(getSignatureFromTransaction(transaction));
}

export async function waitForBalance(
  rpc: SolanaRpc,
  owner: KeyPairSigner["address"],
  minimum: bigint,
): Promise<bigint> {
  const started = Date.now();
  for (;;) {
    const balance = BigInt(
      (
        await withBackoff(() =>
          rpc.getBalance(owner, { commitment: "finalized" }).send(),
        )
      ).value,
    );
    if (balance >= minimum) {
      return balance;
    }
    if (Date.now() - started > 30_000) {
      throw new Error(
        `saldo ${balance} lamports insuficiente; mínimo ${minimum}. No RPC público da devnet o airdrop está fechado; financie a carteira antes da demo.`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

export async function airdropIfLocal(
  rpcUrl: string,
  recipient: KeyPairSigner,
  amount: bigint,
): Promise<void> {
  const host = new URL(rpcUrl).hostname;
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    return;
  }
  const rpc = createRpc(rpcUrl);
  const signature = await rpc.requestAirdrop(recipient.address, lamports(amount)).send();
  const started = Date.now();
  for (;;) {
    const status = await rpc
      .getSignatureStatuses([signature], { searchTransactionHistory: true })
      .send();
    if (status.value[0]?.confirmationStatus === "finalized") {
      return;
    }
    if (Date.now() - started > 30_000) {
      throw new Error("airdrop local não finalizou");
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

export async function createTestMint(options: {
  rpcUrl: string;
  payer: KeyPairSigner;
  decimals: number;
  amount: bigint;
}): Promise<{ mint: string; payerAta: string }> {
  const rpc = createRpc(options.rpcUrl);
  const mint = await generateKeyPairSigner();
  const space = BigInt(getMintSize());
  const rent = await withBackoff(() =>
    rpc.getMinimumBalanceForRentExemption(space).send(),
  );
  const createMint = getCreateAccountInstruction({
    payer: options.payer,
    newAccount: mint,
    lamports: rent,
    space,
    programAddress: TOKEN_PROGRAM_ADDRESS,
  });
  const initializeMint = getInitializeMint2Instruction({
    mint: mint.address,
    decimals: options.decimals,
    mintAuthority: options.payer.address,
  });
  await sendInstructions(options.rpcUrl, options.payer, [createMint, initializeMint]);
  const [payerAta] = await findAssociatedTokenPda({
    mint: mint.address,
    owner: options.payer.address,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  const createAta = await getCreateAssociatedTokenIdempotentInstructionAsync({
    payer: options.payer,
    ata: payerAta,
    owner: options.payer.address,
    mint: mint.address,
  });
  const mintTo = getMintToInstruction({
    mint: mint.address,
    token: payerAta,
    mintAuthority: options.payer,
    amount: options.amount,
  });
  await sendInstructions(options.rpcUrl, options.payer, [createAta, mintTo]);
  return { mint: mint.address, payerAta };
}
