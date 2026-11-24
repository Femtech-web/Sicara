# Sicara threat model

This document distinguishes observed results from the intended private-collateral design. It is not an audit or a claim that public lending is ready.

## Scope and evidence

The original operator-custodied testnet pilot completed deposit, confidential borrowing, repayment and shielded return. The operator could read received ZEC amounts and associate them with borrowers.

The separate client-held experiment has verified a proof over a real confirmed note, funded fresh threshold receivers and prepared a signed timelocked default against an actual confirmed deposit. A matched cUSDC loan then borrowed, fully repaid and finalized its KMS settlement; the lender withdrew principal and earned interest. After the direct-return window expired, the frozen transaction moved collateral to protected escrow and returned private change. The borrower/co-signer then signed the escrow refund after canonical repayment checks; a client scan confirmed both payments and the spent escrow note, with 72 return confirmations. Restart reused exact signed bytes, and a repeated send recognized the existing transaction. A second isolated loan then completed normal threshold release: its borrower scan confirmed the shielded receipt and spent collateral with 34 confirmations. These results establish isolated normal and repaid-loan backup returns, **not** safe unpaid-default handling, independent signing operators or borrower–deposit unlinkability. Public ZEC intake remains disabled.

## Assets and boundaries

- **Client secrets:** Zcash viewing material, note witnesses and the client's key share. The intended design keeps them outside the ordinary app backend. Compromising the client device defeats that boundary.
- **Signing authority:** fresh 2-of-3 shares for client, co-signer and lender, with separate custody and recovery-escrow groups. Two shares alone do not supply the private note witness needed to construct a spend. The client must not pre-authorize arbitrary alternative spends.
- **Loan values:** supported token balances, debt and lender earnings are encrypted by Zama. Contract ACLs authorize the relevant wallet and computation; encrypted handles are not plaintext balances.
- **Coordination:** Zcash collateral checks and Ethereum borrowing are joined by a trusted attestor. Ethereum does not directly verify Zcash consensus or the native Halo2 proof. This is not a trustless bridge.
- **Operational state:** durable input, custody-key, default, signing-nonce and release reservations must survive crashes. Restoring stale backups can defeat local safety records.

## What each party can learn

| Party | Information available |
| --- | --- |
| Public observers | EVM addresses, contract calls, matching, policy terms, settlement/default outcomes and timing. Shielded Zcash activity still exposes transaction structure, fees and timing. Cross-chain correlation is not eliminated. |
| Borrower/client | Its collateral amount, viewing material, note witnesses and authorized loan values. |
| Original custody operator | Received ZEC amounts and the deposit-to-borrower association. The completed custodial pilot does not provide privacy from that operator. |
| Ordinary backend in the intended client-held path | Public eligibility/loan identifiers and coordination data, without collateral viewing material or clear token amounts. Deposit-to-borrower association is not proven hidden. |
| Co-signer in the intended separated deployment | Redacted transaction effects, the frozen spend and signing policy. Amount-blind admission must be enforced by the actual service boundary. |
| Lender | Its authorized supply/earnings and the common public minimum received by recovery escrow; its own EVM identity and loan match remain public. |
| RPC/indexer providers | Request timing, network metadata and any publicly queried addresses or transactions. Client-local shielded scanning does not submit its viewing key or shielded receiver. Public lender UTXO lookups are identifiable. |

**Current test limitation:** the isolated client, co-signer and lender run on one host. Its operator can access the test roles' private files. Separate directories and subprocesses are not independently administered signers, and functional tests do not prove confidentiality against the host operator. Some Sepolia test roles also use the same operator-controlled account.

The funded acceptance run on 5 November 2026 put the co-signer and lender in separate containers behind real SSH tunnels. One person still controlled all three roles. Any two of the three signers can sign, so two signers under one person's control are one operator however they are hosted. That run proves the software and the transport, not independent operators.

## Threats and current controls

| Threat | Control and remaining limit |
| --- | --- |
| Fabricated collateral or chain state | Native proof/signature and note membership checks; pinned network, anchors and block hashes; confirmation and reorg checks. The isolated test explicitly trusts one server. Strict public use requires independent source agreement; RPC agreement is still a trust assumption, not a consensus proof. `--my-wallet` local tests also require a second operator's raw blocks to show a mined transaction using that root, before anything is spent; the signing services themselves still use one source. |
| One Zcash server lying about a root | On the `mined-anchor-second-operator` route every signer fetches blocks from a second operator (Tatum), recomputes their hashes and merkle roots, and requires a mined spend that used the root. It also requires both blocks to be on the header chain of Seam's relay on Base Sepolia, which checks each header's proof of work before storing it. A relay that lags means wait. The lender input is checked with `gettxout`, through Tatum only. Scans still come from one server, so a false scan causes a failed loan rather than a wrong signature. Testnet proof of work is cheap to produce, so on testnet the relay adds less than it would on mainnet. |
| A hidden spend of the collateral note | Each peer reads the second operator's blocks from its own enrollment height to the anchor and refuses if the note's nullifier appears. The client names the note's height, so a peer never starts later than its own enrollment. A signer restored from backup has a later file date, so it checks a shorter range unless the note's height is earlier. A failing or lagging server means wait, never sign. This is slow on a free Tatum key: about one block a second per signer, which is about an hour for a loan enrolled a day earlier. |
| Early withdrawal or reuse of collateral | Fresh per-loan key, frozen default/nullifier, dedicated lender input and durable role reservations before signing/eligibility; on-chain claim/key replay protection. These depend on correct signing services, honest policy records and non-collusion. No standalone balance proof enforces a lock. |
| Default executable before maturity | The default needs a non-final transparent lender input to make the height lock effective. A shielded-only transaction's lock time is insufficient. The frozen transaction mined after maturity into protected escrow. Funded early-rejection tests passed on 5 November 2026: the network refused the default before maturity on all three loans, then accepted it after maturity on the default and backup loans. That refusal came from the scan server's mempool, not an independent consensus check. |
| False repayment or premature release | Canonical successful Sepolia receipts, runtime pinning, registration binding, KMS-verified settlement and twelve confirmations precede release admission. Native signing must consume the exact admitted transaction. UI labels and caller-supplied paid flags are not authority. The normal funded return passed in the one-host harness; independent service deployment remains under integration. |
| Late payment, missing worker or delayed KMS proof | Debt resolution stays pending until the required verified outcome arrives. Lack of a proof is not proof of default. The repaid loan's missed-release branch was confirmed live through escrow; the unpaid default ran funded on 5 November 2026, and a Zcash source outage and a signer outage were drilled live. A delayed or missing KMS outcome still needs a funded test. Block-height deadlines and Ethereum timestamps are different clocks. |
| Crash, duplicate send or nonce reuse | Write-ahead reservations, exact signed packets, persisted FROST rounds and hash reconciliation. Ambiguous outcomes stop rather than create a replacement transaction. This can sacrifice availability. Lost files, rollback and dishonest records remain risks. A peer that froze a default for a loan whose preparation was abandoned cannot be cleared by the client; its operator has to archive it. |
| Unauthorized decryption or key disclosure | Wallet-scoped FHE access, private viewing signatures, tab-memory values, private local files and server-only credentials. XSS, compromised extensions, malicious dependencies or a compromised signing host can bypass application-level protections. |
| Default valuation and recovery fairness | The fixed public minimum is not a debt-proportional payout. Depending on debt and valuation it may take more ZEC than needed; a price fall can also make recovery insufficient. Receiving ZEC does not itself settle a lender's confidential-token claim. Prices are illustrative, and fair surplus/fee/conversion rules plus funded default tests remain unresolved. |
| Lender losses or false yield claims | Interest is credited from actual repayments, with isolated offer accounting. Matching and fixed terms are public. Defaults, fees, outages and recovery failure can cause losses; interest is not guaranteed. Valueless cUSDC is not Circle USDC. |

## Test-identifier correlation

One isolated loan used a test claim derived from its custody key and spend nullifier. That identifier can be correlated when the nullifier appears on Zcash; its already published transaction cannot be made private retroactively. New test authorizations use independent opaque random claims instead. This avoids that direct identifier construction but does not establish anonymous credentials, hide matching from the attestor or prevent timing correlation. Do not present the existing test as an unlinkability demonstration.

## Explicit non-goals and open gates

No verified borrower–deposit unlinkability, lender anonymity, traffic-analysis resistance, protection from a compromised client/host, trustless cross-chain verification or production security claim is made. NEAR Intents is planned routing, not an implemented privacy or collateral-verification mechanism. Borrower ZEC is not invested in yield strategies.

Before public ZEC intake: run the same journey with three separately controlled operators and with real browser wallets; test a delayed or missing KMS outcome; test a real chain reorganization, since that drill is simulated; establish the public chain-state policy; and independently review the cryptographic and custody assumptions. The funded runs on 5 November 2026 ([evidence](private-notes/acceptance-evidence-2026-11-05.md)) do not remove these gates.

For transaction receipts and implementation status, see [README verification](README.md#verification) and [recorded live evidence](README.md#recorded-live-evidence).
