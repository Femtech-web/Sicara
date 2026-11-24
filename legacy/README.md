# Legacy

Earlier versions of Sicara, kept because their recorded testnet runs are evidence and their tests still pass. Nothing in `packages/` or `cli/` imports from here, and [tests/unit/architecture.test.ts](../tests/unit/architecture.test.ts) keeps it that way.

## v1: the operator-custodied loan

The first working loop: an operator-run wallet received the ZEC, a database-backed worker tracked confirmations, an attestor authorized borrowing on Sepolia, and the worker sent the ZEC back after verified repayment. It completed a real testnet deposit, borrow, repay and shielded return. Because the operator held the collateral, it was replaced by the threshold-key design in `packages/`.

| Path | What |
| --- | --- |
| `v1/services/database` | PostgreSQL adapters and migrations |
| `v1/services/zcash` | Wallet sidecar client, collateral worker, operation journal, address validator (its own Rust crate) |
| `v1/services/issuance`, `v1/services/settlement` | Borrowing authorization and repayment-triggered release |
| `v1/scripts` | The worker, its checks, migrations and the first Zcash spike |

The web app's original borrow screens and its `/api/loans` and `/api/auth` routes still use v1's database code. They will be removed when the interface moves to the current design.

## Prototypes

Three generations of the threshold design came before the current one. Each ran real testnet loans, and each one's lessons are in the current code.

| Path | Generation |
| --- | --- |
| `prototypes/isolated` | Single-machine sessions trusting one Zcash server: the first funded threshold deposit, normal and backup returns |
| `prototypes/scripts`, `prototypes/services` | Separate role services on one host, then same-host enrollment harnesses |
| `prototypes/tests` | Their tests, and research tests such as the anonymous-credential and value-binding math |

## Running

```sh
pnpm test:legacy
node --import tsx legacy/v1/scripts/<script>.ts
node --import tsx legacy/prototypes/scripts/<script>.ts
```

`prototypes/isolated` has its own dependencies: run `npm install` there first.
