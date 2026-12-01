import Link from "next/link";
import { AppShell } from "@/components/layout/app-shell";
import { pageMetadata } from "@/config/metadata";
import { ReplayPlayer } from "@/features/proof/components/replay-player";
import { PageHead } from "@/features/proof/components/page-head";
import { recordedLoans } from "@/features/proof/model/records";

export const metadata = pageMetadata("/replay", "Replay", "Watch real Sicara test loans play back screen by screen, with every Zcash and Sepolia transaction at the moment it happened.");

export default function ReplayPage() {
  const loans = recordedLoans.map(({ id, title, summary, outcome, borrowed, date, record, replay }) => ({ id, title, summary, outcome, borrowed, date, record, replay }));
  return <AppShell>
    <div className="mx-auto w-full max-w-[1240px] pb-12 pt-4 sm:pt-8">
      <PageHead eyebrow="Replay" title="Watch a real loan, start to finish." lede={<>Each screen is what the borrower saw, rebuilt from the run’s saved log by the same code the app uses. Every transaction appears at the moment it happened, and you can <Link href="/verify" className="font-semibold text-[#c4cbff] underline-offset-4 hover:underline">check each one</Link> against the chains.</>} />
      <p className="mt-4 max-w-3xl px-1 text-[12.5px] leading-5 text-[#7f8aa6]">These runs used real Zcash testnet and Sepolia transactions, with both signers in Docker on one machine and scripted wallets for the borrower and lender. They show the software working, not three independent people.</p>
      <div className="mt-8"><ReplayPlayer loans={loans} /></div>
    </div>
  </AppShell>;
}
