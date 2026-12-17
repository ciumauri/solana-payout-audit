# solana-payout-audit

[![CI](https://github.com/ciumauri/solana-payout-audit/actions/workflows/ci.yml/badge.svg)](https://github.com/ciumauri/solana-payout-audit/actions/workflows/ci.yml)

MIT · TypeScript · Node 20+

---

## Português

Listas de pagamento pretendido e o que a rede Solana realmente registrou costumam divergir. Este projeto envia cada linha **uma única vez** na rede de teste e, em comando separado, audita se cada linha foi paga exatamente uma vez, para a carteira certa, no token certo e no valor certo.

### Problema (3 linhas)

1. Você tem um CSV de pagamentos pretendidos e precisa executá-los sem pagar a mesma linha duas vezes.
2. Depois precisa provar, só com a rede, se cada linha bateu exatamente uma vez.
3. Na Solana, “transação não encontrada” só vira definitivo quando o blockhash expira — e é isso que o journal do `send` usa.

### Uso

```bash
npm ci
npm run build

# chave do pagador (JSON de 64 bytes, estilo Solana CLI); nunca commitar
export PAYER_KEYPAIR_PATH=./.keys/payer.json
export SOLANA_RPC_URL=https://api.devnet.solana.com

npm run send -- --csv payouts.csv --journal journal.jsonl
npm run audit -- --csv payouts.csv --payer <ENDERECO_DO_PAGADOR> --json audit.json
```

CSV:

```text
run_id,row_id,recipient,mint,amount_base_units
payroll-42,1,Recipient...,Mint...,1000000
```

Valores sempre em unidades-base inteiras (`BigInt`). Endereço inválido, valor ≤ 0 ou `(run_id,row_id)` repetido derrubam o arquivo inteiro antes de qualquer envio. Cada pagamento leva memo on-chain `"<run_id>/<row_id>"`.

`send` só roda se o RPC devolver exatamente o genesis hash **hardcoded** da devnet pública (`EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG` em `DEVNET_GENESIS_HASH`). Qualquer outro hash (mainnet, local, etc.) é recusado. Não há flag para contornar. Teste unitário cobre RPC que devolve outro hash.

`audit` é só leitura, em qualquer rede: CSV + endereço do pagador, sem chave e sem journal. Sai com código ≠ 0 se alguma linha não estiver `paid_once`.

**Saldo de teste:** o airdrop do RPC público da devnet está fechado (`410`). Obtenha SOL de devnet por qualquer faucet (ou validador local) e coloque a chave do pagador em `PAYER_KEYPAIR_PATH`. O script de demo/crash **não** depende de um faucet específico.

### Regra de expiração

Antes de assinar, o journal grava `intent` com a assinatura e o `lastValidBlockHeight` do `getLatestBlockhash`. Se o processo morrer e o `send` voltar a ver um `intent` aberto, ele **não** reenvia: consulta o status da assinatura; se finalizada, grava `confirmed`; se não encontrada e `getBlockHeight() > lastValidBlockHeight`, grava `expired` e só então monta uma transação nova; se não encontrada e o blockhash ainda vale, a linha fica pendente. Assim, rodar `send` duas vezes no mesmo CSV (ou matar no meio e rodar de novo) não paga ninguém duas vezes.

### Demonstração (devnet pública, 2026-12-17)

```text
payer BncKHQ8JMuHxchUgmtB5useUSKyLGN9RWA7aVSBwyMsV
mint CiQaiVsfZ63QC4ZN1C6SEqv1fJiCXBoU396sL3mjAN4H
csv demo-output/payouts.csv
demo-1797539953180/r1 sent https://explorer.solana.com/tx/28GpsqbtDBEeFTm8zeCH1aeEkGmXJuRg3sPB4pKGPcWEVKyeXt5qHvm7renixdbNcMKHoZX4sSnUqY7E4XVig6Yf?cluster=devnet
demo-1797539953180/r2 sent https://explorer.solana.com/tx/2nTGV9YMyBAPnhtdf9VCbGbEiik8TSRbBipYyhbyFze2JFD75KDaudWRJh7Z19masB1JHJUxZXcy3uxus5CbMsJ6?cluster=devnet
demo-1797539953180/r3 sent https://explorer.solana.com/tx/4cGX9YKeVTbqkzG65GgHBvzD1FR5dvqBPc3SvH4iVtQ1oNBhUpypbJmibNhMxYGFobrZF3tijk9q2wF9eQKTJ6j7?cluster=devnet
payer	BncKHQ8JMuHxchUgmtB5useUSKyLGN9RWA7aVSBwyMsV
run_id	row_id	status	signatures	expected	observed
demo-1797539953180	r1	paid_once	28GpsqbtDBEeFTm8zeCH1aeEkGmXJuRg3sPB4pKGPcWEVKyeXt5qHvm7renixdbNcMKHoZX4sSnUqY7E4XVig6Yf	100000	100000
demo-1797539953180	r2	paid_once	2nTGV9YMyBAPnhtdf9VCbGbEiik8TSRbBipYyhbyFze2JFD75KDaudWRJh7Z19masB1JHJUxZXcy3uxus5CbMsJ6	200000	200000
demo-1797539953180	r3	paid_once	4cGX9YKeVTbqkzG65GgHBvzD1FR5dvqBPc3SvH4iVtQ1oNBhUpypbJmibNhMxYGFobrZF3tijk9q2wF9eQKTJ6j7	300000	300000
extras: none
ok	true
```

### Ensaio crash-resume (devnet pública, 2026-12-17)

CSV de 20 linhas; `send` filho morto com `kill -9` logo após o primeiro `confirmed` no journal; `send` de novo até o fim; `audit`.

```text
--- kill -9 pid=577317 after first confirmed ---
--- child exited code=null signal=SIGKILL killed=true ---
--- journal at crash ---
{"ts":"2026-12-17T20:56:27.796Z","event":"intent","runId":"crash-1797540986202","rowId":"1","signature":"5r9WG82jRHNB3FZv7UQEqgRneXj8bVEfM3uuasEsby91H5dXoBgzuQsttbtn4X4ABZgJPZhVQ1sbBok1toKJUQ29","lastValidBlockHeight":"521178650"}
{"ts":"2026-12-17T20:56:29.417Z","event":"confirmed","runId":"crash-1797540986202","rowId":"1","signature":"5r9WG82jRHNB3FZv7UQEqgRneXj8bVEfM3uuasEsby91H5dXoBgzuQsttbtn4X4ABZgJPZhVQ1sbBok1toKJUQ29","lastValidBlockHeight":"521178650"}
confirmed rows at crash: 1
open intents without confirmed: 0 -> -
--- resume send ---
crash-1797540986202/1	skipped_confirmed	5r9WG82jRHNB3FZv7UQEqgRneXj8bVEfM3uuasEsby91H5dXoBgzuQsttbtn4X4ABZgJPZhVQ1sbBok1toKJUQ29
crash-1797540986202/2	sent	45dQjTb7So6H1YqcZwPSeey7KSEkZv5i72SjN9aT2N3BppyYvUgYgECDrwLvXKzxRBvSK2hoFXFCYLhTKgu2kUvt
… (linhas 3–19 omitted) …
crash-1797540986202/20	sent	2nSsR8GyGf377QgBdtonsEGnuKDgAbnQMbgZeTRtsGHeZ1WGo9jrdWWJNWjhXop4Xps7MFugRajG2d7jh7asXNKC
--- audit ---
… 20× paid_once …
extras: none
ok	true
PASS crash-resume: 20 paid_once, extras none
```

Rodar de novo: `PAYER_KEYPAIR_PATH=… npm run crash-resume` (requer SOL de devnet na carteira do pagador).

### Limitações

- Tokens com taxa de transferência (Token-2022 transfer fee): o crédito observado pode ser menor que o valor da instrução; a auditoria usa o delta de saldo.
- Transações com mais de um pagamento: o matching é por memo; vários créditos na mesma tx não são modelados como linhas separadas além do memo.
- Contas de token fechadas depois do pagamento: o histórico ainda conta se a tx finalizada existir; saldos atuais podem sumir.
- RPC público com histórico incompleto: a auditoria só vê o que o nó devolve em `getSignaturesForAddress` / `getTransaction`.
- Nonces duráveis: se usados, o blockhash não expira da mesma forma; este projeto não trata durable nonce e a regra de `expired` não se aplica a eles.
- `send` não roda em mainnet.
- Validador local antigo pode não trazer Memo v4 (`Memo4c2pN8afCj…`); clone da devnet ou Agave recente com o programa presente.

### Versões e documentação consultada

| Pacote | Versão |
| --- | --- |
| `@solana/kit` | 8.6.0 |
| `@solana/kit-plugin-rpc` | 0.23.0 |
| `@solana/kit-plugin-signer` | 0.23.0 |
| `@solana-program/token` | 0.19.0 |
| `@solana-program/memo` | 0.16.0 |
| `@solana-program/system` | 0.16.0 |
| Node | 20+ (demo rodou em 22.22.0) |

Links oficiais usados antes de escrever o código:

- Cliente TS recomendado: https://www.solana.com/docs/clients/javascript
- Kit docs: https://www.solanakit.com/docs
- Confirmação e expiração por blockhash: https://www.solana.com/docs/core/transactions/confirmation
- Transações / durable nonces: https://solana.com/docs/core/transactions e https://solana.com/docs/core/transactions/durable-nonces
- Criar mint / transferir tokens: https://www.solana.com/docs/tokens/basics/create-mint e https://www.solana.com/docs/tokens/basics/transfer-tokens
- RPC: `getLatestBlockhash`, `getSignatureStatuses`, `getSignaturesForAddress`, `getTransaction`, `getGenesisHash`, `requestAirdrop`
- Clusters / faucet: https://solana.com/docs/references/clusters e https://solana.com/developers/guides/getstarted/solana-token-airdrop-and-faucets
- Memo atual (v4): `Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH` via `@solana-program/memo` / https://idl.solana.com/docs

**O que mudou em relação a algumas expectativas antigas:** o SDK recomendado para código novo é `@solana/kit` (não web3.js 1.x). O airdrop RPC público da devnet está fechado (`410`; obtenha SOL de devnet por qualquer faucet). O exemplo de `getGenesisHash` em algumas docs mostra `GH7ome3…`; a constante no código é o genesis da devnet pública `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`, comparado com o que o RPC devolve. Memo para envio usa o programa v4 (`Memo4c2pN8afCj…`, SPL Memo); a auditoria aceita v1/v3/v4.

### Testes

```bash
npm test          # unitários (CI)
npm run test:local  # integração; precisa de solana-test-validator em 127.0.0.1:8899 com Memo v4
```

O teste local **não** roda no CI.

---

## English

Intended payout lists and what Solana actually recorded often diverge. This project sends each CSV row **exactly once** on the test network and, separately, audits the chain for paid-exactly-once, correct wallet, mint, and amount.

### Problem (3 lines)

1. You have a CSV of intended payments and must execute them without paying the same row twice.
2. Afterwards you must prove from the chain alone whether each row landed exactly once.
3. On Solana, “transaction not found” becomes final only after the blockhash expires — which is what the `send` journal uses.

### Usage

```bash
npm ci
npm run build
export PAYER_KEYPAIR_PATH=./.keys/payer.json
export SOLANA_RPC_URL=https://api.devnet.solana.com
npm run send -- --csv payouts.csv --journal journal.jsonl
npm run audit -- --csv payouts.csv --payer <PAYER_ADDRESS> --json audit.json
```

Amounts are always integer base units (`BigInt`). Invalid address, non-positive amount, or duplicate `(run_id,row_id)` reject the whole file before any send. Each payment carries on-chain memo `"<run_id>/<row_id>"`.

`send` refuses unless the RPC returns the hardcoded public-devnet genesis (`DEVNET_GENESIS_HASH`). No bypass flag. Unit tests cover a wrong-hash refusal.

`audit` is read-only on any network: CSV + payer address, no key, no journal. Non-zero exit if any row is not `paid_once`.

**Test SOL:** public RPC airdrop is closed. Get devnet SOL from any faucet (or a local validator); demos do not hard-depend on a particular faucet URL.

### Expiry rule

Before signing, the journal writes `intent` with the signature and `lastValidBlockHeight` from `getLatestBlockhash`. If the process dies and `send` sees an open `intent`, it does **not** resend: it checks signature status; if finalized, writes `confirmed`; if not found and `getBlockHeight() > lastValidBlockHeight`, writes `expired` and only then builds a new transaction; if not found while the blockhash is still valid, the row stays pending. Running `send` twice on the same CSV (or crashing mid-run and retrying) does not double-pay.

### Demo (public devnet, 2026-12-17)

Same output and explorer links as in the Portuguese section above. Crash-resume drill (20 rows, kill -9 after first journal `confirmed`, resume, audit → 20× `paid_once`) is documented there too.

### Limitations

- Transfer-fee tokens: observed credit can differ from the instruction amount; audit uses balance deltas.
- Multi-payout transactions: matching is memo-based.
- Token accounts closed after payment: finalized history still counts; live balances may vanish.
- Incomplete public RPC history.
- Durable nonces are untreated; the expiry rule does not apply to them.
- No mainnet `send`.
- Older local validators may lack Memo v4.

### Versions & docs consulted

Same table and links as above. Notable doc deltas: prefer `@solana/kit`; public RPC airdrop is closed on devnet (use any faucet); `DEVNET_GENESIS_HASH` is the hardcoded public-devnet constant compared to RPC `getGenesisHash`; send with Memo v4, audit against all supported memo program IDs.
