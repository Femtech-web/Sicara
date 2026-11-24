import Link from "next/link";
import { AppShell } from "@/components/layout/app-shell";
import { pageMetadata } from "@/config/metadata";

export const metadata = pageMetadata('/docs', 'How it works', 'How Sicara lends confidential cUSDC against shielded ZEC: three key holders, no bridge, and every step checked on both chains.');

const sections = [
  ["overview", "The idea"],
  ["people", "Three people, one key"],
  ["borrow", "A loan, step by step"],
  ["outcomes", "How a loan ends"],
  ["privacy", "What stays private"],
  ["trust", "What you rely on"],
  ["testnet", "Try it"],
] as const;

const borrowSteps = [
  ["Fund your loan wallet", "Your Sicara client makes a fresh shielded wallet for this loan. You send it test ZEC from any testnet wallet."],
  ["Deposit your collateral", "Your client moves the collateral into the loan’s shared key. Your computer shows you the transaction and asks you to approve it in your terminal."],
  ["Set up with your lender", "Your co-signer and lender each check your collateral on their own machines. A loan market opens on Sepolia, your lender funds it, and all three of you sign a time lock on the collateral."],
  ["Borrow", "Your Sepolia wallet registers the loan and borrows up to the limit. The amount is encrypted on chain: only you and the contract’s rules know it."],
  ["Repay", "Repay what you borrowed plus 2%. Zama’s decryption network then proves on chain that your debt is zero, without revealing any amount."],
  ["Get your ZEC back", "You and your co-signer sign your ZEC back to you. Your client checks that it arrived, and your lender withdraws principal plus interest."],
];

const outcomes = [
  ["Repaid", "The normal case above. The borrower and co-signer sign the return, so the lender can’t block it."],
  ["Unpaid", "After the deadline, Sepolia proves the debt is still owed. Once Zcash reaches the time lock’s height, the transaction everyone signed in advance moves the minimum collateral into escrow and returns the rest to the borrower. The lender and co-signer then sign the lender’s claim."],
  ["Repaid, but the return was missed", "If the normal return can’t complete before the time lock opens, the same advance transaction runs, and the borrower and co-signer sign a refund out of escrow. A late return never hands repaid collateral to the lender."],
];

function Steps({ items }: { items: string[][] }) {
  return <ol className="mt-6 divide-y divide-white/8">
    {items.map(([title, description], index) => <li key={title} className="flex gap-4 py-5 first:pt-0">
      <span aria-hidden="true" className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-[#7e8aff]/10 text-xs font-bold text-[#b5bdff]">{index + 1}</span>
      <div><h3 className="text-base font-semibold text-[#edf0f5]">{title}</h3><p className="mt-2 text-sm leading-7 text-[#a1abc1]">{description}</p></div>
    </li>)}
  </ol>;
}

function Terms({ items }: { items: string[][] }) {
  return <dl className="mt-6 space-y-5 text-sm leading-7">
    {items.map(([term, text]) => <div key={term}><dt className="font-semibold text-[#d3daeb]">{term}</dt><dd className="mt-1 text-[#a1abc1]">{text}</dd></div>)}
  </dl>;
}

const heading = "text-2xl font-semibold tracking-tight";
const section = "mt-12 scroll-mt-8 border-t border-white/10 pt-8";

export default function DocsPage() {
  return <AppShell>
    <div className="mx-auto w-full max-w-[1040px] px-2 pb-12 pt-4 sm:px-6 sm:pt-9">
      <Link href="/" className="inline-flex min-h-11 items-center rounded-md text-sm text-[#b6bed2] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#8798ff]">← Back to Sicara</Link>
      <div className="mt-6 grid items-start gap-10 md:grid-cols-[180px_minmax(0,1fr)] md:gap-14">
        <aside className="md:sticky md:top-8">
          <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#7f8ba7]">How it works</p>
          <nav aria-label="Guide contents" className="mt-3 flex flex-wrap gap-x-5 md:flex-col md:gap-0">
            {sections.map(([id, label]) => <a key={id} href={`#${id}`} className="inline-flex min-h-11 items-center rounded-md text-sm text-[#a1abc1] transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#8798ff]">{label}</a>)}
          </nav>
        </aside>
        <article className="min-w-0">
          <section id="overview" aria-labelledby="overview-heading" className="scroll-mt-8">
            <p className="text-xs font-semibold text-[#aeb9ff]">The Sicara guide</p>
            <h1 id="overview-heading" className="mt-3 max-w-xl text-4xl font-bold leading-[1.14] tracking-[-0.045em] sm:text-5xl">Keep your ZEC.<br />Borrow privately.</h1>
            <p className="mt-6 max-w-xl text-base leading-8 text-[#a1abc1]">Sicara lends confidential dollars on Ethereum against shielded ZEC on Zcash. Your ZEC never leaves Zcash and no bridge holds it. It stays shielded, locked in a key you share with two other people, until the loan ends.</p>
            <div className="mt-7 rounded-2xl border border-[#8798ff]/20 bg-[#8798ff]/5 p-5 text-sm leading-7 text-[#b6bed2]">
              <p className="font-semibold text-[#e0e4ff]">Testnet</p>
              <p className="mt-1">Sicara runs on Zcash testnet and Ethereum Sepolia with valueless test assets. Funded test loans have completed every path: repaid, unpaid with the lender’s claim, and the backup return. New users can’t deposit yet. That opens once three independent people run the signers, because the security depends on it.</p>
            </div>
          </section>
          <section id="people" aria-labelledby="people-heading" className={section}>
            <h2 id="people-heading" className={heading}>Three people, one key</h2>
            <p className="mt-5 text-sm leading-7 text-[#a1abc1]">Each loan gets its own key, split three ways. Any two of the three can sign, so no single person can move the collateral alone. Each part of the key is created on, and never leaves, its owner’s machine.</p>
            <Terms items={[
              ["The borrower", "Deposits the ZEC, borrows and repays from their wallet, and approves every Zcash transaction on their own computer."],
              ["The co-signer", "Runs a signer that checks Zcash and Sepolia itself before signing anything. It signs only the outcome the chains show. If it sided with the borrower or the lender instead, those two could move the collateral together, which is why the three must be different people."],
              ["The lender", "Funds the loan from their own wallet and runs a signer too. They get principal plus 2% back, or the collateral if the loan isn’t repaid."],
            ]} />
          </section>
          <section id="borrow" aria-labelledby="borrow-heading" className={section}>
            <h2 id="borrow-heading" className={heading}>A loan, step by step</h2>
            <Steps items={borrowSteps} />
            <p className="text-sm leading-7 text-[#a1abc1]">The limit is the same for every loan of the same collateral size, so it doesn’t reveal your exact deposit. Interest is a flat 2% of what you borrow.</p>
          </section>
          <section id="outcomes" aria-labelledby="outcomes-heading" className={section}>
            <h2 id="outcomes-heading" className={heading}>How a loan ends</h2>
            <Terms items={outcomes} />
          </section>
          <section id="privacy" aria-labelledby="privacy-heading" className={section}>
            <h2 id="privacy-heading" className={heading}>What stays private</h2>
            <Terms items={[
              ["Hidden", "Your ZEC amounts and addresses, which stay shielded on Zcash. The amount you borrow, what you owe and what you repay, which stay encrypted on Sepolia. Your viewing keys, which never leave your computer."],
              ["Public", "That a loan market exists, its fixed limit and deadlines, the wallet addresses that use it, and when each step happens."],
              ["Not yet shown", "That nobody can link your Zcash deposit to your Ethereum wallet. Timing and the public market can connect them."],
            ]} />
          </section>
          <section id="trust" aria-labelledby="trust-heading" className={section}>
            <h2 id="trust-heading" className={heading}>What you rely on</h2>
            <Terms items={[
              ["Two of three", "That at least two of the three key holders follow the rules. Readiness checks refuse to open deposits until three different people say they run the signers, but a statement can’t prove it."],
              ["Zcash data", "Each signer reads Zcash from two providers and checks the blocks against proof-of-work headers held by an independent relay. That’s strong evidence, but it isn’t a node verifying every rule."],
              ["The market operator", "One key deploys each loan market, mints the test tokens and confirms that a loan’s collateral is locked. Replacing that confirmation with a proof is planned."],
              ["Zama", "Zama’s coprocessors and key holders, who compute on encrypted values and prove the repayment outcome."],
            ]} />
          </section>
          <section id="testnet" aria-labelledby="testnet-heading" className={section}>
            <h2 id="testnet-heading" className={heading}>Try it</h2>
            <p className="mt-5 text-sm leading-7 text-[#a1abc1]">You need the Sicara client on your computer, two Sepolia wallets (one borrows, one lends) with a little test ETH, and about 0.22 test ZEC. Open <strong className="font-semibold text-[#d3daeb]">Faucets</strong> in the app for test funds. Your co-signer and lender run a signer each, using the operator guide that comes with Sicara.</p>
            <p className="mt-4 text-sm leading-7 text-[#a1abc1]">cUSDC is a self-issued, valueless test token. It isn’t Circle’s USDC and can’t be redeemed. Never send mainnet assets to a test address, and never share a seed phrase, password or key with anyone, including Sicara.</p>
            <Link href="/" className="mt-7 inline-flex min-h-11 items-center justify-center rounded-full bg-[#e7eaff] px-6 text-sm font-bold text-[#181c33] transition-colors hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#8798ff]">Open Sicara →</Link>
          </section>
        </article>
      </div>
    </div>
  </AppShell>;
}
