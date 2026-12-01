# Architecture

Sicara lets someone borrow confidential cUSDC on Ethereum Sepolia against shielded ZEC on Zcash testnet, without either chain holding the other's assets. There is no bridge. Instead, the ZEC sits in a per-loan 2-of-3 threshold key held by three people: the borrower, a co-signer and the lender. Each of them runs a signer that refuses to sign anything until it has checked both chains itself.

## The system

```mermaid
flowchart LR
  subgraph B["Borrower's machine"]
    APP["Web app"]
    WALLET["Browser wallet"]
    RUN["Loan service<br/>cli/run.ts"]
    CS["Client signer + vault"]
    APP -- "127.0.0.1" --> RUN
    APP --> WALLET
    RUN --> CS
  end
  subgraph C["Co-signer's machine"]
    COS["Signer + vault"]
  end
  subgraph L["Lender's machine"]
    LS["Signer + vault"]
    LW["Lender wallet"]
  end
  subgraph Z["Zcash testnet"]
    ZR["zec.rocks<br/>(scans)"]
    TT["Tatum<br/>(raw blocks)"]
  end
  subgraph E["Ethereum Sepolia"]
    POOL["Lending pool<br/>(FHEVM)"]
    KMS["Zama decryption<br/>network"]
  end
  subgraph BS["Base Sepolia"]
    RELAY["Seam relay<br/>(Zcash headers,<br/>proof of work checked)"]
  end
  CS <-- "SSH tunnels" --> COS
  CS <-- "SSH tunnels" --> LS
  COS <-- "SSH tunnel" --> LS
  CS & COS & LS --> ZR & TT
  CS & COS & LS -- "read only" --> RELAY
  CS & COS & LS -- "read only" --> POOL
  WALLET & LW --> POOL
  POOL --> KMS
```

Every service listens on 127.0.0.1 only and needs a bearer token. Machines reach each other through SSH tunnels to keys their owners install. No machine ever receives another's key share, vault or viewing key.

## One loan

1. **Create the keys.** The three people meet in an enrollment mailbox (`cli/relay.ts`) and run a distributed key generation (`cli/join.ts`). Each machine shows a roster code, and all three compare it on a call before anyone types `SAME`.
2. **Deposit.** The borrower sends shielded ZEC to the loan's custody address.
3. **Check the collateral.** Before a market exists, each signer checks the note on its own (see below). This step can take a while, so it happens before any deadline starts.
4. **Fund.** A lending pool is deployed for the loan, and the lender supplies cUSDC from their own wallet. The amount is encrypted.
5. **Lock.** All three sign a default transaction in advance. It can't be mined before a fixed Zcash height, because it spends a transparent input from the lender that is locked until then. The client sends it once immediately, and the network refuses it as too early. That refusal is recorded as evidence.
6. **Borrow.** The borrower's wallet registers the loan and borrows an encrypted amount, up to a ceiling every loan of this size shares.
7. **End the loan.** There are three ways it can end:
   - **Repaid:** the borrower repays principal plus 2%. Zama's decryption network proves on chain that the debt is zero, then the borrower and co-signer sign the ZEC back.
   - **Unpaid:** after the deadline, Sepolia proves the debt is still owed. After the Zcash height, the pre-signed default moves the minimum collateral into escrow and returns the surplus to the borrower. The lender and co-signer then sign the lender's claim.
   - **Repaid, but the return was missed:** the same default runs after the Zcash height, and then the borrower and co-signer sign a refund out of escrow.

Any two of the three can sign, so the co-signer decides between the borrower and the lender. It will only sign the outcome the chains show.

## Layers

The TypeScript lives in `packages/`, in layers. Each layer may import only the layers below it, and [tests/unit/architecture.test.ts](../tests/unit/architecture.test.ts) fails the build if one doesn't.

| Package | What it does | May import |
| --- | --- | --- |
| `shared` | Runs the native binary, loopback HTTP helpers, terminal prompts | none |
| `model` | Types and parsers shared by the web app and the services, Seam's relay interface, and the public evidence checks | none |
| `verification` | Checks chain state: Zcash roots, notes and blocks; Sepolia settlement and default proofs; transaction effects | `shared`, `model` |
| `custody` | Vaults, per-loan enrollment, sealed records, write-ahead journals and their witnesses, local consent | `shared`, `model` |
| `signing` | Admission before every signing round, the signing rounds themselves, lender claim and borrower refund | `shared`, `verification`, `custody` |
| `participant` | A signer's long-running service, joining a loan, the actions a participant can take | `shared`, `verification`, `custody`, `signing` |
| `loan` | The borrower's loan service: the journey from deposit to return, wallet steps, readiness gates | `shared`, `model`, `verification`, `custody`, `signing` |

Around them:

- `crates/sicara-native` is the Rust side: FROST threshold signing, PCZT construction, the time-locked default, lightwalletd scanning and Zcash block parsing. TypeScript calls it as a subprocess with JSON on stdin. It refuses to print anything that looks like key material.
- `cli/` holds the commands people run. `cli/internal/` holds processes the services start themselves.
- `contracts/` holds the FHEVM lending pool and confidential test token (Hardhat).
- `src/` is the web app. It reaches the protocol only through `packages/model`.

## What a signer checks before it signs

A signer runs these checks itself, in its own process, before it creates a nonce. A failed check means it doesn't sign. When a source is unavailable, the signer waits: it never treats a missing answer as a yes or a no.

| Question | How it is answered |
| --- | --- |
| Is the Zcash root real? | zec.rocks supplies the root, and Tatum supplies raw blocks. The signer recomputes each block's hash, merkle root and parent link, and needs a mined transaction that spent from that root. Both the root's block and that transaction's block must also be on the header chain held by [Seam](https://github.com/Himess/seam)'s relay on Base Sepolia, at least three blocks deep. The relay checks every header's Equihash solution, difficulty and chain work, so faking a root needs a forged proof-of-work chain, not just two operators lying. |
| Is the collateral note still unspent? | The signer reads every block from its own enrollment height to the root's height, and refuses if the note's nullifier appears. It starts no later than its own enrollment, so the client can't skip an earlier spend. |
| Is the lender's time-lock input still there? | Tatum's `gettxout` must still show it, with the expected script. |
| Is this the market we agreed to? | The pool's code hash, cutoffs and minimum collateral are read from Sepolia and compared with the market pinned at the lock. |
| Was the debt repaid? | The settlement transaction and the registration must be twelve blocks deep and match the pinned binding. The pool must show the loan as settled under the pinned code. |
| Is the debt unpaid after the deadline? | The pool must hold the decryption network's verified "debt outstanding" outcome. A pending outcome is not a default. |
| Does the transaction do what was approved? | The signer reads the transaction's effects from its redacted form (destination, amount, lock time) and compares them with the approved job. |

## Failure handling

- **Write-ahead journals.** Every operation on a signer's state is journalled: begin, the operation itself, a sealed receipt, then finish. Each journal head is also checkpointed with witnesses that the other two participants run. A backup older than what the witnesses saw can't be restored, so restoring can never roll a signer back to before a signature.
- **Exact transactions.** A signed transaction is saved before it is sent. A lost response is reconciled against the chain and is never sent again with different bytes. Each signer's decision journal allows one outcome per escrow note, so the borrower's refund and the lender's claim can't both be signed.
- **Wait or stop.** A slow or missing data source leaves a loan waiting on the same saved step. Disagreement, for example a conflicting root, a changed contract or a failed check, stops it instead.

## Ports

| Port | Service |
| --- | --- |
| 3000 | Web app |
| 43119 | Companion pairing |
| 43120 | Borrower's loan service |
| 43221 to 43223 | Signing: client, co-signer, lender |
| 43224 to 43226 | Escrow signing: client, co-signer, lender |
| 43240 to 43251 | Journal witnesses |
| 43300 | Enrollment mailbox |

## Trust that remains

- **The market operator.** One key deploys each market, mints the valueless test tokens, and signs that a loan's collateral is eligible. The pool trusts that signature. A Zcash proof verified on chain could replace it, which is on the roadmap.
- **Zcash data.** Scans come from zec.rocks, and roots and notes are cross-checked against Tatum. Blocks are then matched against proof-of-work-checked headers from Seam's relay. Testnet proof of work is cheap, so on testnet this mostly proves the design; on mainnet it would be the strong check. Header proof of work doesn't show that each transaction is valid, and the lender's time-lock input is still checked through Tatum alone.
- **Operators.** The security assumes the three signers are run by three different people. Readiness refuses to open deposits until three signed statements say so, and a statement can't prove it.

See the [threat model](../THREAT-MODEL.md) for who can learn what, and [docs/results](results/) for the funded runs.

## Checking the results yourself

Each funded run leaves public records in [docs/results](results/): its transaction ids, a log of what the borrower's client showed and when, and an inclusion proof for each Zcash transaction. The proof is the transaction's Merkle path in its block, recorded once by `pnpm verify prove`.

`packages/model/public-evidence.ts` turns a record into claims, and each claim is checked against public chains with no keys. The checks read Sepolia receipts and events from public nodes. For a Zcash transaction, they hash the Merkle path up to the block's root and compare it with the header Seam's relay holds on its proof-of-work chain, so no Zcash data provider is trusted. A source that doesn't answer leaves a claim unchecked, never passed.

The same checks run in two places: on the `/verify` page in a browser, and as `make verify` in a terminal. `/replay` plays each run back through the app's own `loanView`, so every screen is the one the borrower saw.

## Repository map

```text
packages/        The protocol, in layers (above)
crates/          sicara-native: threshold signing, PCZTs, the time lock, Zcash scanning
contracts/       FHEVM lending pool and confidential test token (Hardhat)
cli/             Commands: companion, relay, join, participant, run, sweep, attest, readiness, verify
src/             The web app (Next.js)
tests/           unit/ by package, integration/ across processes
docker/          The signer image, a two-signer local test, the operator kit
docs/            This file, the operator guide, run results
legacy/          The original operator-custodied loan and earlier prototypes, not used by the product
```
