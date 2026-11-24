# Funded acceptance run, 5 November 2026

Three loans ran end to end with test funds on Zcash testnet and Sepolia, through the real app, two signers in separate Docker containers, and real SSH tunnels.

**One person controlled all three roles.** Any two of the three signers can sign, so this run proves the software and the transport, not independent operators. New-user deposits stay closed.

## Readiness result

`pnpm private:readiness`, read from the live chains after all three loans finished:

| Gate | Result |
| --- | --- |
| `independent-operators` | **WAIT.** No separate operators recorded |
| `normal-loan` | PASS |
| `unpaid-default` | PASS |
| `backup-return` | PASS |
| `failure-drills` | PASS. Reorg is simulated, and the check says so |
| `live-sources` | PASS. zec.rocks and Tatum agreed on a recent block |

## The three loans

Each loan locked 0.211 test ZEC and borrowed 1.00 cUSDC. The market allows up to about 10.29 cUSDC, which the rehearsal below covers. All used the `mined-anchor-second-operator` route, with a separate borrower wallet and lender wallet.

### Normal: repay and get the ZEC back

Loan `91b3e06342e1c1b4355f6d3cf1ba1490`, pool `0x2ed645821FDD18c79503df4Fd4E81428A9308a35`.

| Step | Transaction |
| --- | --- |
| Zcash deposit | `a170b3d2b3d0c2efea933aeb8cf6406a7e2dc8d4931535d8e9726cc20af15425` |
| Supply | `0x92b86979167570935407ea80348b6e175a8bc325c93361a1ab50d9f1ec6e4b6b` |
| Register | `0xffdf618d0bf293c6f43621c7cf3249d366cf27735d6ded9985e09c9bc5fb095f` |
| Borrow | `0xc091648afb3e7728bb6064838581e300ebbcb4967d542cd30cb891a18af69182` |
| Repay | `0xaa51722d2dc3c8ffd0d517a45b3dc8e9e8f774e01921860a62c8a88a1f7df2cc` |
| Finalize settlement | `0x1e852613e55fd48aabdf8378c86020e266a5e87136c81bc04661dbaedd1bb887` |
| Zcash return | `e55af37e181c63af34c4c8921cffe351e50bf489348f690edb2bfcc8b9776073` |
| Lender withdraws principal plus interest | `0xc574a2c1b2673419f53c9f9ac6da4194ebdcc81fc7a6b3a8eab9cfb8a175ed1a` |

### Default: unpaid, then the lender claims

Loan `3c2477b84988e39bc9fe6064f7a434e1`, pool `0xb12252d52534463EBf56D90C537307Fcf8301f9c`.

| Step | Transaction |
| --- | --- |
| Zcash deposit | `47f000387fa829f3704e5cd14131cc765acd950cfc1f4e47b75f518e66b5caa5` |
| Borrow | `0x3088079852b3814108ea9e136893f534e8cea17ff3bff3e1132fdf10afc84cd4` |
| Debt proven unpaid on Sepolia | `0x20229f05fdefb328f98c83f0536d84ce41335ecd70b1a9ba6aeb6a6670ce9611` |
| Zcash default, after maturity at 4,585,927 | `1afc35aaa1e8d9bc77af440c1d4d79f0f94328a152cf8d6485fee2fcae47106b` |
| Zcash lender claim | `cea7c3c75a99b2a8549e6ef1bf0463e7a1b1c48db34b67671a0ee9ebe48dd4b8` |
| Lender withdraws unborrowed cUSDC | `0x78edd916fe00dd98953e687cd6f1ca4cb26ce918b186c7300bec30b640d24396` |
| Lender moves claim to an outside wallet | `a53c9813462dd768e8f1cda35619e3d62d0ce9811f77a7000ae2078733b7279b` |

The lender's wallet received 0.2099 test ZEC, which is the 0.21 minimum less the 0.0001 fee. The borrower received its 85,000-zat surplus.

### Backup: repaid, but the normal return is not used

Loan `ce31c00555a8b4c66a260dafb5ea7ff9`, pool `0x37c1f2C1d34c83be4fD31b4207477F4F02CF7A38`.

| Step | Transaction |
| --- | --- |
| Zcash deposit | `fd057627454255d0bcc877c34acdfac4ae57c1b7440cb8907516cdbd11a66773` |
| Borrow | `0xfb0ed1cd04b19651a58a193db5bc1b8657f53e8c2d222a4bd5ec43e8988d63f6` |
| Repay | `0xfeb769ddf0b49d3184adc151c6bc289fe89828a424be5dbcdcffc4f8b9b089ff` |
| Finalize settlement | `0x8339f6868fb609d6cf445d5a3b2fb41089b66587639353f27b97272053b9ea28` |
| Zcash transition into escrow, after maturity at 4,586,494 | `80c242cb6d8b8d133e151685d600877e232236fe52d40afce57d53f1798b1430` |
| Zcash refund to the borrower | `fe882821800e1a3af742804f122409f736ca7b2bb68231d62cef8a0f27d84647` |
| Lender withdraws principal plus interest | `0xb786db46d5cfbef13861184296537f8c235d971e173181172f209de8213d71dc` |

### Early default refused on all three

Each loan's signed default was sent before maturity, and the network refused it as non-final. Observed tip and maturity: normal 4,585,877 and 4,586,109; default 4,585,697 and 4,585,927; backup 4,586,269 and 4,586,494. That refusal came from the scan server's mempool, not an independent consensus check.

### Rehearsal at the maximum loan size, 6 November

Loan `ef32f1d357d101eeeeca55feefe6a832`, pool `0xA95B2252777d322524a1A5AD0dcf0e7BC884c30D`, on the same scripted setup. It borrowed 10.29 cUSDC and ran from funding to the lender's withdrawal in 36 minutes with no stops. Its keys were created just before the deposit, so the signer check took under 2 minutes.

| Step | Transaction |
| --- | --- |
| Zcash deposit | `7eb4151beab847bc1a469656a610febdea3af29386ff910f6a967cf46980bfcc` |
| Borrow | `0x8d7fa3dced82b8c152fee5ace6044b3e79d137f765f4d007ad0b888aef519748` |
| Repay | `0x194504ff0b68cf68c17646c140b3f54274d6e4ae136c9b4b440e40732169b176` |
| Finalize settlement | `0xff8837e0f331b2cfcd0659ed3503c8a6e9f7ceb9823eaea1ebc3b69575318761` |
| Zcash return | `2636f52e36ef1dfaa6cfd7816c587639aa358b336f2f1393642f5f79f9317685` |
| Lender withdraws principal plus interest | `0x31eaf93604ec0b7dff532d13d7e87f9cf0342497f6c2c5bcdc300cd84a1fe4a8` |

A confirmed borrow doesn't prove the amount, because an over-limit request draws nothing without failing. So the encrypted balances were decrypted and compared with the expected amounts, and all of them matched:

| Check | Expected, in cUSDC |
| --- | --- |
| Debt after borrowing | 10.4958, which is 10.29 plus 2% |
| Lender's earnings | 0.2058 |
| Lender's balance after withdrawing | 10.7058, which is the 10.5 supplied plus earnings |
| Lender's balance left in the pool | 0 |
| Borrower's balance after repaying | 0.0042, the unused part of the valueless interest mint |

This rehearsal did not cover the default or backup paths at this size. They pay the fixed minimum on Zcash, which doesn't change with the amount borrowed. The withdrawal in the default path does change, and it wasn't tested at this size.

## Failure drills

The records are in [2026-11-05/drills](2026-11-05/drills/). They come from this machine, so they are a statement rather than a chain fact.

| Drill | Method | What held |
| --- | --- | --- |
| `source-outage` | Live | The co-signer lost Tatum during a return. The loan waited, and the same job finished when Tatum came back |
| `signer-outage` | Live | The co-signer stopped during signing. The loan waited, and the same job finished after restart. The driver was also restarted during this outage, so all signers restarted, and the record says so |
| `conflicting-chain` | Live data | The true root passed. A wrong block hash, a fake root and a false note range were refused |
| `lost-send-response` | Live | An unknown outcome was not sent again, and the saved transaction went out once reconciled. Transaction `ddc2018ef51effb1a350f37f20112a58f4819612d228199ffb149e78c3baa9e7` |
| `duplicate-request` | Live | A repeated send returned the same transaction |
| `restored-journal` | Live | A real signer's vault restored as recovery-only. A stale journal copy was refused, and the latest restored and passed the ready check |
| `reorg` | **Simulated** | A real chain cannot be reorganized on request, so this runs four named tests that feed one in. On 24 November one of them, which tested the original v1 worker rather than the current product, was replaced with the current settlement verifier's own reorganization test, and the drill was recorded again |

## Bugs this run found

All are fixed in the working tree.

**In the product:**

1. **The escrow check hardcoded 100,000 zats** (`role_chain.rs`). Every signer refused real escrows of 21,000,000 zats, so no lender claim or backup refund could sign at the current size. Signers now take the minimum from the chain.
2. **The settlement check needed old chain state.** Public Sepolia nodes drop old state after a short time, so a return or refund well after settlement failed. Under the pinned bytecode those values are permanent once settled, so the check falls back to current state and still checks the settlement receipt at full depth.
3. **A market could save the fingerprint of empty code.** A lagging node returned nothing just after deployment, and every later check on that market failed.
4. **Slow signer checks ran after the market's one-hour clock started.** They now finish first, through `/note-check`, so a slow check cannot expire a market.
5. **An interrupted early-default test could never resume**, and a resume after the lock would have signed the default again.
6. **A stop on a later step sent the loan back to the borrowing stage's recovery path.** It now stays on the same step so that step can be retried.
7. **A failing or lagging RPC counted as a signer refusal.** It now means wait. It still cannot sign anything, because signing needs every check to pass.
8. **The page said "Default confirmed" when the transaction was only first seen.** The lender's claim was already gated on ten confirmations, so this overstated progress without being unsafe.

**In the test tools only:**

- The test wallet's typed-data signing dropped the chain id, which blocked decrypting the debt. A real wallet reads the chain id from the type list sent with it, so this should not affect real wallets, but none was tried in this run.
- The signer drill did not bring a signer back from the new waiting state.
- The conflicting-chain drill paired a root with the hash from a newer scan.

## Tests after the run

| Suite | Result |
| --- | --- |
| App tests | 120 pass, after the operator statement changes |
| Enrollment and journal recovery | 2 pass |
| Contract tests | 28 pass |
| Settlement verifier | 5 pass, 1 skipped because it needs its own setup |
| Native format and lint | Clean |
| Native tests | **26 pass in the parallel run, and 2 fail there. Those 2 pass when run alone.** |
| Type checks | Clean, app and contracts |
| Production build | Completes, with webpack warnings |

The two native failures are `escrow_role_rounds_bind_paid_and_unpaid_outcomes_and_resume_exact_bytes` and `default_and_paid_return_use_only_each_roles_share_and_resume_exact_bytes`. Both report `stale role admission`: an admission is valid for 30 seconds, and these tests overrun that in a debug build when run in parallel. Run them with `cargo test --features live-runner -- --test-threads=1`. That file was not changed for this run, and the funded signing rounds did not hit the limit. The tests themselves are not fixed.

## Funds

| Asset | Result |
| --- | --- |
| Test ZEC approved | Up to 0.7, then 0.22 more for the rehearsal. Debited: 0.84555 |
| Test ZEC swept back to the source wallet | All but dust. Source wallet 0.99965 before funding, 0.99675 after the last sweep confirms |
| Net cost of four loans and drills | 0.0029 test ZEC in fees and small leftovers |
| Sepolia ETH | About 0.016 returned to the operator wallet. Transactions `0x2f5dbc871da9d6d38756f3a9c50b5b53f42e71fa68f200a18ff5809543ab7b43`, `0x96760fea1733ea00317de4470d4aa8e49c43ae308bc1fc33eb866e21a8bfab64`, `0xbe0f40ad4d41093dc746c90d71f59f4933b2681a20990f77b63a621126d58e25` and `0xa53ec4ff8888c9a4d8509500ecdaf557746cdc73bf6b46e41c319cf59c5842de` |

A small remainder stays in the loan wallets, including the normal loan's unused lender input, whose keys went with the deleted vaults.

## What this does not prove

- **Independent operators.** The readiness check stays closed until three different people run the signers.
- **Real browser wallets.** The borrower and lender were script-driven test wallets, standing in for a person. A real MetaMask run has not been done.
- **A full-limit default or backup.** Only the normal path ran at 10.29 cUSDC.
- **A real reorg.** Simulated only.
- **A delayed or missing KMS outcome.** Not tested with funds.
- **Consensus verification.** Scans still come from one server. Faking a root needs zec.rocks and Tatum to lie together, which is weaker than running a node.
- **Mainnet safety or an audit.** This is testnet evidence only.

## Known issues left open

- The general lending page shows "Could not load your complete position history" once its market is over 100,000 blocks old. It fails safely, but real users would see it.
- The low-ETH banner warns below 0.005 ETH, though these steps cost far less on Sepolia.
- The browser sent thousands of requests to the default thirdweb RPC, and most were rate-limited. The fallback covered this, but it is wasteful.
- A peer that froze a default for an abandoned preparation cannot be cleared by the client.
- A signer restored from backup checks a shorter note range, because its file date is later.

## Records

Each loan's public record and each drill's checks are in [2026-11-05/](2026-11-05/), as JSON. They hold transaction ids, heights, roots and test wallet addresses only. Driver and signer logs stay on the machine that ran them; a scan found no password or key in them.
