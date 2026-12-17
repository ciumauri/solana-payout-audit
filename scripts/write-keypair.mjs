import { writeFileSync, mkdirSync } from "node:fs";
import { generateKeyPairSigner } from "@solana/kit";
import { extractBytes } from "../src/keypair.ts";

const path = process.argv[2] ?? ".keys/demo-payer.json";
mkdirSync(".keys", { recursive: true });
const signer = await generateKeyPairSigner(true);
writeFileSync(path, `${JSON.stringify(Array.from(await extractBytes(signer)))}\n`, { mode: 0o600 });
console.log(signer.address);
