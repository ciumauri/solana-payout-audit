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

Antes de assinar, o journal grava `intent` com a assinatura e o `lastValidBlockHeight` do `getLatestBlockhash`. Se o processo morrer e o `send` voltar a ver um `intent` aberto, ele **não** reenvia: lê a altura finalizada **antes** do status da assinatura; se finalizada, grava `confirmed`; se não encontrada, só declara `expired` quando a altura for maior que `lastValidBlockHeight + margem` (padrão **32** blocos, `SOLANA_PAYOUT_EXPIRY_MARGIN_BLOCKS`) **e** houver **duas** observações seguidas “não encontrada” (intervalo entre leituras). Fora disso a linha fica `pending`. Motivo: RPC público é um conjunto de nós; um atraso cruzado de altura/status poderia reenviar cedo demais. Sem journal, o `send` pagina o histórico do pagador por memo + débito até provar cada linha ou recusar se o teto impedir a prova (ver Limitações).

### Demonstração (devnet pública, 2026-12-18)

```text
payer BncKHQ8JMuHxchUgmtB5useUSKyLGN9RWA7aVSBwyMsV
mint 843ot39wzEWb6z7sx1oBdoppUa6g9dofiTZD8NwFuCyY
csv demo-output/payouts.csv
demo-1797603423946/r1	sent	https://explorer.solana.com/tx/4nPHycCQ93HgZMYvU8wDdLHm2NtDKtNWQGyVKKom5juYt6boJRryQJvhaYWb8jwu8nzfPZ3meTmZC7yNeWEvefbB?cluster=devnet
demo-1797603423946/r2	sent	https://explorer.solana.com/tx/2YhjFMdRf8yYfUjMQZCTw2Gef75mAkLkqCkcpTTub6QebjAQpvh556pZfqZa86i1wdBo2BtDs3iN7j7R12xZ3mT6?cluster=devnet
demo-1797603423946/r3	sent	https://explorer.solana.com/tx/h71r18kAxHLQw2pb2Q3qD9LaUXPdC7DmKJxF8E72gdQa5MvikMQSs4SU8f52fzodZVAH8PMxvBTuS9Wmjcrjs5M?cluster=devnet
payer	BncKHQ8JMuHxchUgmtB5useUSKyLGN9RWA7aVSBwyMsV
run_id	row_id	status	signatures	expected	observed
demo-1797603423946	r1	paid_once	4nPHycCQ93HgZMYvU8wDdLHm2NtDKtNWQGyVKKom5juYt6boJRryQJvhaYWb8jwu8nzfPZ3meTmZC7yNeWEvefbB	100000	100000
demo-1797603423946	r2	paid_once	2YhjFMdRf8yYfUjMQZCTw2Gef75mAkLkqCkcpTTub6QebjAQpvh556pZfqZa86i1wdBo2BtDs3iN7j7R12xZ3mT6	200000	200000
demo-1797603423946	r3	paid_once	h71r18kAxHLQw2pb2Q3qD9LaUXPdC7DmKJxF8E72gdQa5MvikMQSs4SU8f52fzodZVAH8PMxvBTuS9Wmjcrjs5M	300000	300000
extras: none
ok	true
```

### Ensaio: queda com intent aberto (devnet pública, 2026-12-18)

CSV de 20 linhas; `kill -9` no instante em que o journal tem `intent` sem `confirmed`; resume até zerar pendentes; `audit`. Pausas de teste (só em devnet) abrem a janela:

- `SOLANA_PAYOUT_TEST_PAUSE_AFTER_INTENT_MS` — após gravar `intent`, antes do broadcast
- `SOLANA_PAYOUT_TEST_PAUSE_AFTER_SEND_MS` — após o broadcast, antes de gravar `confirmed`

Recusadas se o RPC não for a devnet pública (`assertDevnetGenesis`). Uso: `PAYER_KEYPAIR_PATH=… npm run crash-open-intent`.

#### Corte A — antes do envio (`PAUSE_AFTER_INTENT=7000`)

```text
--- journal at crash ---
{"ts":"2026-12-18T15:01:44.245Z","event":"intent","runId":"before_send-1797606030651","rowId":"1","signature":"3dZtP1ddfJYVEz3PWStrH32r3CRqzPe8bXrRY9HjnF8X4MuW9J7fL6Gbdu4B1gFZgc3S7zzV8YH4GursF73zsge6","lastValidBlockHeight":"521446760"}
open_intents=1
--- open-row decision ---
row 1: action=resent sig=2wbvB7C1Zpd3C1LnxEB8mynFgZFUoJsSy5Cq2pSX7koMK2PVu7kX7hTT9URXuYh6CR28VY5qqjcKNHm2XjNnxXfp roundMs=131678
round_1=1:resent,2:sent,…,20:sent
--- audit ---
20× paid_once · extras: none · ok true
PASS before_send
```

Decisão: intent **não** estava na rede; blockhash (+ margem) expirou → `expired` + **reenvio** (`resent`). Sem duplicata.

#### Corte B — depois do envio (`PAUSE_AFTER_SEND=7000`)

```text
--- journal at crash ---
{"ts":"2026-12-18T14:51:01.362Z","event":"intent","runId":"after_send-1797605389207","rowId":"1","signature":"4qq1FoByLXSsfgGvMJqyUzfvh1spM7yGiYbBkrgFfHX3P5ULDZKVS4qANfjj6VneGuczsvBtLkHD9hT8jPUQ43Zv","lastValidBlockHeight":"521444131"}
open_intents=1
--- open-row decision ---
row 1: action=confirmed sig=4qq1FoByLXSsfgGvMJqyUzfvh1spM7yGiYbBkrgFfHX3P5ULDZKVS4qANfjj6VneGuczsvBtLkHD9hT8jPUQ43Zv roundMs=129187
round_1=1:confirmed,2:sent,…,20:sent
--- audit ---
20× paid_once · extras: none · ok true
PASS after_send
```

Decisão: mesma assinatura **encontrada e finalizada** → `confirmed` **sem reenviar**.

### Limitações

- Só o programa de token clássico (`TOKEN_PROGRAM` / SPL Token) é suportado no `send` — sem Token-2022 / transfer fee / extensions.
- O memo on-chain é `"<run_id>/<row_id>"`; o CSV rejeita memo com mais de **566** bytes UTF-8 (`MAX_MEMO_BYTES`). Esse limite não é revalidado na montagem da instrução além do parse.
- Transações com mais de um pagamento: o matching é por memo + débito do pagador; vários créditos na mesma tx não são modelados como linhas separadas além do memo.
- Contas de token fechadas depois do pagamento: o histórico ainda conta se a tx finalizada existir; saldos atuais podem sumir.
- RPC público com histórico incompleto: a auditoria só vê o que o nó devolve em `getSignaturesForAddress` / `getTransaction`.
- Idempotência sem journal: o `send` pagina o histórico do pagador até achar o memo+débito de cada linha ainda não confirmada no journal, ou até o histórico acabar, ou até o teto `SOLANA_PAYOUT_SEND_HISTORY_CAP` (padrão **5000** assinaturas). Se o teto for atingido antes de provar as linhas restantes, ou se alguma `getTransaction` do trecho varrido não devolver o corpo, o `send` **recusa** enviá-las e sai com código ≠ 0 — falta de visibilidade não é tratada como “não pago”. Custo no pior caso: cerca de `ceil(N/1000)` chamadas `getSignaturesForAddress` mais até N `getTransaction` (N = teto); a varredura para cedo quando todas as linhas pendentes já foram encontradas. O ensaio local de 60 linhas usa **um** destinatário e 60 `row_id` (60 carteiras novas exigiriam ~0,12 SOL só em ATAs); o teto depende do número de linhas e assinaturas, não de carteiras distintas.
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

Before signing, the journal writes `intent` with the signature and `lastValidBlockHeight` from `getLatestBlockhash`. If the process dies and `send` sees an open `intent`, it does **not** resend: it reads finalized height **before** signature status; if finalized, writes `confirmed`; if not found, it only declares `expired` when height is greater than `lastValidBlockHeight + margin` (default **32** blocks, `SOLANA_PAYOUT_EXPIRY_MARGIN_BLOCKS`) **and** two consecutive not-found observations agree. Otherwise the row stays `pending`. Without a journal, `send` pages payer history for memo + payer debit until each row is proven, or refuses if the history cap prevents proof (see Limitations).

### Demo (public devnet, 2026-12-17)

Same output and explorer links as in the Portuguese section above. Open-intent crash drills (kill -9 with journal `intent` and no `confirmed`; before-broadcast → `resent`; after-broadcast → `confirmed` without resend; both audit to 20× `paid_once`) are documented there, including test-only pause env vars refused off devnet.

### Limitations

- Classic SPL Token program only on `send` — no Token-2022 / transfer fees / extensions.
- On-chain memo is `"<run_id>/<row_id>"`; CSV rejects memos over **566** UTF-8 bytes (`MAX_MEMO_BYTES`).
- Multi-payout transactions: matching is memo + payer debit.
- Token accounts closed after payment: finalized history still counts; live balances may vanish.
- Incomplete public RPC history.
- Journal-less idempotency pages payer history until every unconfirmed CSV memo is found, history ends, or `SOLANA_PAYOUT_SEND_HISTORY_CAP` (default 5000) is hit. Hitting the cap without proof, or failing to load a scanned transaction body, refuses those sends (non-zero exit). Worst-case RPC cost: ~`ceil(cap/1000)` signature pages plus up to `cap` `getTransaction` calls; scan stops early when all pending rows are found. The local 60-row drill uses **one** recipient and 60 `row_id`s (60 new wallets would cost ~0.12 SOL in ATAs alone); the cap depends on row/signature count, not distinct wallets.
- Durable nonces are untreated; the expiry rule does not apply to them.
- No mainnet `send`.
- Older local validators may lack Memo v4.


### Versions & docs consulted

Same table and links as above. Notable doc deltas: prefer `@solana/kit`; public RPC airdrop is closed on devnet (use any faucet); `DEVNET_GENESIS_HASH` is the hardcoded public-devnet constant compared to RPC `getGenesisHash`; send with Memo v4, audit against all supported memo program IDs.
