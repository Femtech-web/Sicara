# Sicara signer containers

Two uses, one image.

## Run a signer for someone else's loan

`participant/Dockerfile` builds one signer, for a co-signer or lender to run on their own machine. It holds that person's sealed key share and never sees the borrower's keys. `.dockerignore` is an allowlist, so env files, keys and test sessions never enter the image.

A signer checks every loan itself against zec.rocks and Tatum, so it needs its own Tatum key in `SICARA_TATUM_API_KEY`. It listens on loopback only. Other participants reach it through an SSH tunnel to a key they install. Password login is off.

[docs/operators.md](../docs/operators.md) has the step-by-step guide for all three people. `make-operator-kit.sh` bundles only the source a signer builds from. Build the image on the signer's own machine rather than sharing one: an image built on one CPU type won't run on another.

## Test the whole flow on one machine

`compose.yml` starts a co-signer and a lender on separate filesystems. `acceptance/run.py` plays all three participants through the real app and real SSH tunnels, on Zcash testnet and Sepolia.

**One person controls both signers here.** Any two of the three signers can sign, so this proves the software and the tunnels, not independent operators. The `independent-operators` readiness check stays closed after a run, and it should.

```sh
docker compose -f docker/compose.yml build
python3 docker/acceptance/run.py up        # containers and tunnels
python3 docker/acceptance/run.py join normal
python3 docker/acceptance/run.py fund normal
sh docker/acceptance/detach.sh .local/acceptance/logs/drive-normal.log drive normal complete
```

`detach.sh` keeps a run alive if the editor restarts and keeps the Mac awake. A run stops itself cleanly on SIGTERM, and its progress is saved for the next `drive`.

| `drive` flag | What it does |
| --- | --- |
| `--amount N` | Borrows N cUSDC instead of 1.00. The maximum is 10.29 |
| `--default-path` | Leaves the loan unpaid, then runs the default and the lender's claim |
| `--recover` | After repayment, uses the backup route instead of the normal return |
| `--reconcile` | Retires an unused market before starting again |
| `--drill-signer` | Stops the co-signer during signing, then brings it back |
| `--drill-source` | Cuts the co-signer off from Tatum during verification, then restores it |

`fund.ts` keeps a ledger with a hard spending limit, so a run cannot use more test ZEC than was approved. Raising the limit is a decision to make on purpose.

Each send from the test-funds wallet rescans it from its birthday, and the scanner refuses more than 100,000 blocks. Before a wallet gets that old, `fund.ts move SESSION` moves its funds to a newer wallet. A move is recorded in `funding-moves.json`, apart from the spending limit.

Other commands:

| Command | What it does |
| --- | --- |
| `run.py sweep SCENARIO ROLE [ADDRESS ZATS]` | Shows a participant's wallet balance, or sends from it |
| `run.py drill-restore save\|check SCENARIO` | Restores a real signer. Run `save`, then `check` after its journal moves on, with that loan's signers up |
| `run.py drill-reorg` | Runs the tests that feed in a reorg, recorded as simulated |
| `run.py evidence SCENARIO...` | Writes public transaction ids for those loans to `.local/evidence/` |

## How long a run takes

- A signer checks the note from its own enrollment height, at about one block per second per signer on a free Tatum key. A loan enrolled a day ago waits about an hour, before any market exists.
- From market deployment to a borrowed loan takes about 15 minutes.
- Repayment closes an hour after deployment, and settlement ten minutes later.
- A default can run about 100 minutes after the lock.

## Clean up

`run.py down` deletes both vault volumes, **including the key shares for any loan still holding funds**. Sweep test funds back first, then run it.
