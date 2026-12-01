# Results

What funded runs on Zcash testnet and Ethereum Sepolia showed, with the public transaction ids to check it yourself. All assets are valueless test assets.

| Date | Run | Result |
| --- | --- | --- |
| 24 November 2026 | [A loan through the redesigned app](2026-11-24-new-app.md): a repaid loan after the restructure, with every signer checking Seam's relay | Passed. The run caught four restructure regressions, all fixed. Same one-person setup |
| 5 and 6 November 2026 | [Funded acceptance](2026-11-05-funded-acceptance.md): a repaid loan, an unpaid default with the lender's claim, a backup refund, a 10.29 cUSDC loan, and seven failure drills | All passed, with two Docker signers controlled by one person. Independent operators are not shown. |

## Checking them

Run `make verify` from a clone, or open `/verify` in the app. Both check every claim against public chains, with no keys or accounts, and report each one as passed, failed or not checked. A claim that gets no answer is never counted as passed.

Each run's folder holds:

| File | What it is |
| --- | --- |
| `acceptance-<run>.json` | The loan's public record: Zcash and Sepolia transaction ids, the market, its deadlines, and the early refusal of the time-locked default |
| `zcash-proofs.json` | Each Zcash transaction's block and Merkle path. Checks hash the path to the block's root and compare it with the header in Seam's relay, which checked that header's proof of work |
| `replay-<run>.json` | What the borrower's client showed and when, as states and transaction ids. `/replay` plays it back through the app's own screens |
| `drills/` | Records of the failure drills. They come from the machine that ran them, so they're statements rather than something checkable on chain |
