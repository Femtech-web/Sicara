# Sicara

**Keep your ZEC. Borrow privately.**

Sicara lends confidential cUSDC on Ethereum Sepolia against shielded ZEC on Zcash testnet. No bridge or custodian holds the ZEC. It stays shielded, in a per-loan key split between the borrower, a co-signer and the lender, and any two of them can sign. Each signer checks Zcash and Sepolia itself before it signs. Zama's FHEVM keeps the amount borrowed, the debt and the repayment encrypted on Sepolia.

**Status:** testnet. Funded loans have completed every path: repaid, unpaid with the lender's claim, and the backup return, including a loan at the full 10.29 cUSDC limit, and on 24 November a loan through the redesigned app. New-user deposits stay closed until three independent people run the signers. The software enforces that gate itself.

[How it works](https://sicara.femdev.site/docs) · [Architecture](docs/architecture.md) · [Results](docs/results/) · [Threat model](THREAT-MODEL.md) · [Run a signer](docs/operators.md) · [Demo video](https://youtu.be/wFmd3BxGiTw)

## What is proven

Each claim below is backed by funded testnet runs with public transaction ids in [docs/results](docs/results/2026-11-05-funded-acceptance.md). Check them all against public chains with `make verify`, or on the app's `/verify` page, with no keys or accounts. Each Zcash transaction is checked through its Merkle path against Seam's proof-of-work relay, so no Zcash data provider is trusted. `/replay` plays every run back screen by screen.

| Claim | Evidence |
| --- | --- |
| Shielded ZEC locks collateral for a confidential loan, and comes back after repayment | Repaid loan: deposit, borrow, repay, zero-debt proof, shielded return, lender paid principal plus 2% |
| An unpaid loan pays the lender, and only after its deadline and time lock | Pre-signed default refused by the network before maturity, accepted after. The lender's claim was signed by lender and co-signer, and the borrower's surplus was returned |
| A repaid borrower can't lose collateral to a missed return | The backup route ran: time-locked default into escrow, then the borrower's refund |
| Amounts stay encrypted and correct | At the 10.29 cUSDC limit, the decrypted debt, lender earnings and balances matched the expected values exactly |
| Signers check the chains themselves | Roots are confirmed across zec.rocks, Tatum and Seam's proof-of-work relay. Notes, market code and settlement are read from the chains |
| Failures wait rather than break | Seven drills: source outage, signer outage, conflicting chain data, lost send response, duplicate request, restored journal, and a simulated reorg |

**Not yet proven:** independent operators (all signers so far were run by one person); a run with real browser wallets; deposit-to-borrower unlinkability; anything about mainnet.

## How a loan works

```mermaid
sequenceDiagram
  actor B as Borrower
  participant C as Co-signer
  participant L as Lender
  participant Z as Zcash
  participant E as Sepolia (FHEVM)
  B->>Z: Deposit shielded ZEC into the loan's 2-of-3 key
  C->>Z: Check the collateral independently
  L->>Z: Check the collateral independently
  L->>E: Fund the loan (encrypted amount)
  B->>C: All three sign a time-locked default in advance
  B->>E: Register and borrow (encrypted amount)
  B->>E: Repay principal plus 2%
  E-->>E: Zama proves the debt is zero
  B->>Z: Borrower and co-signer sign the ZEC back
  L->>E: Lender withdraws principal plus interest
  Note over B,E: Unpaid: after the deadline and time lock, the default moves<br/>the minimum into escrow, and lender and co-signer sign the claim
```

The web app runs on the borrower's own computer and talks to their Sicara client. It shows the loan as a timeline with one next step at a time. Waiting steps check themselves, and recovery options are available only when they apply.

## Architecture

The protocol is TypeScript in layered packages, with a Rust core for the Zcash side. Each package may import only the layers below it, and a test enforces that.

```text
shared · model  →  verification  →  custody  →  signing  →  participant | loan  →  cli · web app
```

| Path | What |
| --- | --- |
| `packages/` | The protocol: chain checks, vaults and journals, signing admission, the signer service, the borrower's loan journey |
| `crates/sicara-native` | FROST threshold signing, PCZT construction, the time-locked default, lightwalletd scanning, Zcash block checks |
| `contracts/` | FHEVM lending pool and confidential test token (Hardhat) |
| `cli/` | `companion`, `relay`, `join`, `participant`, `run`, `sweep`, `attest`, `readiness` |
| `src/` | The web app (Next.js) |
| `docker/` | The co-signer and lender image, a two-signer local test, the operator kit |
| `tests/` | `unit/` by package, `integration/` across processes |
| `docs/` | Architecture, operator guide, results |
| `legacy/` | The original operator-custodied loan and earlier prototypes, kept as evidence |

[docs/architecture.md](docs/architecture.md) covers what each signer checks before signing, how journals and witnesses prevent double-signing after a crash or restore, and the trust that remains.

## Run it

Needs Node 22, pnpm 10, Rust 1.89 or later, and Docker for the signer image.

```sh
make setup        # dependencies, the native signer, and a commit hook that refuses secrets
make check        # types, unit and layering tests, integration suites, contract tests
make check-all    # adds the native Rust suite, legacy tests and the production build
make readiness    # every gate that keeps deposits closed, read from the live chains
make verify       # every recorded loan, checked against public chains with no keys
```

- **A real loan** needs three machines, one per person: [docs/operators.md](docs/operators.md). `make operator-kit` bundles what a co-signer or lender builds their signer from.
- **The whole flow on one machine**, with two Docker signers and real SSH tunnels: [docker/README.md](docker/README.md). One person controls both signers there, so it proves the software, not independent operators.

## Test assets

All assets are valueless. **cUSDC is a self-issued test token, not Circle's USDC, and can't be redeemed.**

| Sepolia contract | Address |
| --- | --- |
| cUSDC token, 6 decimals | [`0x6060Af7f2a5D02AA4ACD1183aC7182Ff1EdFe62A`](https://sepolia.etherscan.io/address/0x6060Af7f2a5D02AA4ACD1183aC7182Ff1EdFe62A) |
| cUSDC faucet | [`0xE95D2095dA1d4aa487Dd730F8E75d1ED80049CC1`](https://sepolia.etherscan.io/address/0xE95D2095dA1d4aa487Dd730F8E75d1ED80049CC1) |

Each loan deploys its own lending pool with fixed deadlines. The pools from the funded runs are listed in [docs/results](docs/results/).

## Roadmap

1. **Independent operators.** Two other people run the co-signer and lender, then a loan runs with real browser wallets. That's the last readiness gate before testnet deposits open.
2. **Remove the market operator's attestation.** The pool currently trusts one key's signature that a loan's collateral is locked. A [Seam](https://github.com/Himess/seam) payment proof verified on chain could replace it.
3. **Borrower privacy across chains.** Hide the link between a Zcash deposit and the Ethereum wallet that borrows against it.
4. **Later:** NEAR Intents routing and reinvesting lender earnings. Borrowers' locked ZEC stays out of yield strategies.

## Built with and acknowledgments

- **Zcash:** [librustzcash](https://github.com/zcash/librustzcash), its wallet, PCZT and protocol crates, Orchard and FROST.
- **Zama:** [FHEVM](https://github.com/zama-ai/fhevm-hardhat-template), the Relayer SDK and OpenZeppelin confidential contracts. The pinned SDK version matches the tested contract toolchain; revalidate before upgrading.
- **Seam:** [Himess/seam](https://github.com/Himess/seam)'s Zcash header relay on Base Sepolia. Signers check blocks against its proof-of-work-verified headers.
- **Zcash data:** [zec.rocks](https://zec.rocks) for lightwalletd scans and [Tatum](https://tatum.io) for raw blocks.
- **Silicr:** [upstream project](https://github.com/mrnetwork0001/Silicr), pinned at `0767b30f645be6e7083c1f4e3cb01c19728f1ef9`, informed the wallet sidecar used by the original loan. Its license and attribution notices are kept.
- **Interface:** Next.js, React, Tailwind, wagmi, viem, Satoshi and Phosphor.

Sicara is an independent, unaudited prototype built for ZECATHON. Its test tokens are not endorsed by Circle or Zama. Third-party components keep their own licenses; this checkout does not declare a project-wide open-source license.
