import Link from "next/link";
import { AppShell } from "@/components/layout/app-shell";
import { pageMetadata } from "@/config/metadata";
import { ArrowRight, Tick } from "@/components/ui/icons";
import { card } from "@/features/loan/components/styles";
import { LiveChecks } from "@/features/proof/components/live-checks";
import { PageHead, Section } from "@/features/proof/components/page-head";
import { drills, readiness, recordedLoans } from "@/features/proof/model/records";
import { loanChecks, utc } from "@sicara/model/public-evidence";

export const metadata = pageMetadata("/verify", "Verify", "Check every claim Sicara makes against public chains, from your browser, with no keys or accounts.");

const proofPath = ["Transaction id", "Merkle path", "Block’s Merkle root", "Header in Seam’s relay", "Proof-of-work chain"];
const sources = [
  ["Sepolia", "Markets, transactions and results come from public Sepolia nodes. Zama’s result counts only if the market emitted it, and the market emits it only after Zama’s signatures over the decrypted bit verify."],
  ["Zcash", "Each Zcash transaction carries its Merkle path, recorded once from its block. This page hashes the path up to the block’s root and asks Seam’s relay whether that block is on the chain it checked."],
  ["Seam’s relay", "A contract on Base Sepolia that stores a Zcash testnet header only after checking its Equihash solution and difficulty. Anyone can feed it. A feeder can delay it, but can’t fool it."],
];
const notProven = [
  ["Independent operators", "Every signer so far was run by one person, in Docker. Two other people running the co-signer and lender is the last gate before deposits open."],
  ["Real browser wallets", "The borrower and lender wallets were scripted stand-ins for a person. A run with a browser wallet such as MetaMask hasn’t been done."],
  ["Deposit-to-borrower privacy", "Timing and the public market can link a Zcash deposit to the Ethereum wallet that borrows against it."],
  ["The market operator’s word", "Each market trusts one key’s signature that a loan’s collateral is locked. Replacing it with a Seam payment proof is planned."],
  ["Mainnet", "Nothing here says anything about mainnet. Every asset is a valueless test asset."],
];
const commands = [
  ["make verify", "The checks on this page, from a terminal. Exits non-zero if any fails."],
  ["make check", "Types, unit and layering tests, integration suites and contract tests."],
  ["make readiness", "Every gate that keeps deposits closed, read from the live chains."],
];

export default function VerifyPage() {
  const loans = recordedLoans.map(({ id, title, outcome, borrowed, date, record, proofs }) => ({ id, title, outcome, borrowed, date, record, proofs }));
  const claims = 1 + loans.reduce((n, l) => n + loanChecks(l.record, l.proofs).length, 0);
  const stats = [[String(loans.length), "funded test loans"], [String(claims), "claims you can check here"], [String(drills.length), "failure drills"], ["0", "keys or accounts needed"]];
  return <AppShell>
    <div className="mx-auto w-full max-w-[1040px] pb-12 pt-4 sm:pt-8">
      <PageHead eyebrow="Verify" title={<>Don’t take our word for it.<br />Check the chains.</>} lede={<>Every claim below is about a public transaction on Zcash testnet or Ethereum Sepolia. Press one button and this page checks them all from your browser. You can also <Link href="/replay" className="font-semibold text-[#c4cbff] underline-offset-4 hover:underline">replay each loan</Link> screen by screen.</>}>
        <dl className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {stats.map(([value, label]) => <div key={label} className={`${card} rounded-2xl px-4 py-4`}><dt className="sr-only">{label}</dt><dd><span className="block text-[28px] font-bold tracking-[-0.04em] text-white">{value}</span><span className="text-[12.5px] text-[#8f9ab4]">{label}</span></dd></div>)}
        </dl>
      </PageHead>

      <Section id="check" eyebrow="Check it now" title="Every claim, against the chains" lede="Grouped by loan. Each row is one claim, what the chain answered, and links to see it on an explorer.">
        <LiveChecks loans={loans} />
      </Section>

      <Section id="how" eyebrow="How a check works" title="No Zcash data provider to trust" lede="A Zcash transaction is checked the way a light client would check it, against headers whose proof of work was verified on another chain.">
        <ol aria-label="How a Zcash transaction is checked" className="flex flex-wrap items-center gap-2">
          {proofPath.map((step, i) => <li key={step} className="flex items-center gap-2"><span className="rounded-full border border-white/10 bg-white/[0.04] px-3.5 py-2 text-[13px] font-semibold text-[#d3daeb]">{step}</span>{i < proofPath.length - 1 && <ArrowRight aria-hidden="true" size={13} className="text-[#7f8aa6]" />}</li>)}
        </ol>
        <div className="mt-5 grid gap-3 md:grid-cols-3">
          {sources.map(([title, text]) => <div key={title} className={`${card} rounded-2xl p-5`}><h3 className="text-[15px] font-semibold text-white">{title}</h3><p className="mt-2 text-[13.5px] leading-6 text-[#a1abc1]">{text}</p></div>)}
        </div>
      </Section>

      <Section id="drills" eyebrow="When something goes wrong" title="Failure drills" lede="Each drill broke something on purpose during a funded run, or in tests where the network can’t be made to fail on demand. In every one, the loan waited or refused rather than signing the wrong thing.">
        <div className="grid gap-3 md:grid-cols-2">
          {drills.map(d => <div key={d.id} className={`${card} rounded-2xl p-5`}>
            <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-[15px] font-semibold text-white">{d.title}</h3><span className={`rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold ${d.method === "live" ? "bg-emerald-300/12 text-emerald-200" : "bg-white/[0.06] text-[#a7b0c6]"}`}>{d.method === "live" ? "Live on testnet" : "Simulated"}</span></div>
            <ul className="mt-3 space-y-2">{d.checks.map(c => <li key={c.name} className="flex gap-2.5 text-[13px] leading-5 text-[#a1abc1]"><span aria-hidden="true" className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full ${c.passed ? "bg-emerald-300/15 text-emerald-200" : "bg-rose-300/15 text-rose-200"}`}><Tick size={9} /></span><span>{c.name.charAt(0).toUpperCase() + c.name.slice(1)}<span className="sr-only">{c.passed ? " (passed)" : " (failed)"}</span></span></li>)}</ul>
          </div>)}
        </div>
        <p className="mt-4 px-1 text-[12.5px] leading-5 text-[#7f8aa6]">Drill records come from the machine that ran them, so they’re a statement rather than something this page can check on chain.</p>
      </Section>

      <Section id="readiness" eyebrow="Why deposits are closed" title={`${readiness.gates.filter(g => g.passed).length} of ${readiness.gates.length} readiness gates pass`} lede={<>New users can’t deposit until every gate passes. The software checks these itself and refuses to open deposits otherwise. Last read from the live chains on {utc(readiness.checkedAt)} with <code className="font-mono text-[13px] text-[#c4cbff]">make readiness</code>.</>}>
        <ul className={`${card} divide-y divide-white/[0.06] rounded-2xl px-5`}>
          {readiness.gates.map(g => <li key={g.id} className="flex gap-3 py-4">
            <span aria-hidden="true" className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full ${g.passed ? "bg-emerald-300/15 text-emerald-200" : "bg-amber-300/12 text-amber-200"}`}>{g.passed ? <Tick size={12} /> : <span className="size-1.5 rounded-full bg-current" />}</span>
            <div className="min-w-0"><p className="text-[14px] font-semibold text-[#e3e7f3]">{g.title}<span className="sr-only">{g.passed ? ": passes" : ": waiting"}</span></p><p className="mt-1 text-[13px] leading-5 text-[#a1abc1]">{g.detail}</p></div>
            <span className={`ml-auto shrink-0 self-start rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold ${g.passed ? "bg-emerald-300/12 text-emerald-200" : "bg-amber-300/12 text-amber-200"}`}>{g.passed ? "Passes" : "Waiting"}</span>
          </li>)}
        </ul>
      </Section>

      <Section id="not-proven" eyebrow="Honest limits" title="What isn’t proven yet">
        <dl className={`${card} divide-y divide-white/[0.06] rounded-2xl px-5`}>
          {notProven.map(([term, text]) => <div key={term} className="grid gap-1 py-4 sm:grid-cols-[220px_1fr] sm:gap-6"><dt className="text-[14px] font-semibold text-[#e3e7f3]">{term}</dt><dd className="text-[13.5px] leading-6 text-[#a1abc1]">{text}</dd></div>)}
        </dl>
      </Section>

      <Section id="terminal" eyebrow="From a terminal" title="Run it yourself" lede="From a clone of the repository, after make setup.">
        <ul className="space-y-3">
          {commands.map(([command, what]) => <li key={command} className={`${card} flex flex-wrap items-center justify-between gap-x-6 gap-y-1 rounded-2xl px-5 py-4`}><code className="font-mono text-[14px] font-semibold text-[#c4cbff]">$ {command}</code><span className="text-[13px] text-[#a1abc1]">{what}</span></li>)}
        </ul>
      </Section>
    </div>
  </AppShell>;
}
