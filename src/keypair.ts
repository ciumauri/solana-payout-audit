import type { KeyPairSigner } from "@solana/kit";

export async function extractBytes(signer: KeyPairSigner): Promise<Uint8Array> {
  const subtle = globalThis.crypto.subtle;
  const privateKey = signer.keyPair.privateKey;
  const exported = new Uint8Array(await subtle.exportKey("pkcs8", privateKey));
  const seed = exported.slice(-32);
  const publicKey = new Uint8Array(
    await subtle.exportKey("raw", signer.keyPair.publicKey),
  );
  const bytes = new Uint8Array(64);
  bytes.set(seed, 0);
  bytes.set(publicKey, 32);
  return bytes;
}
