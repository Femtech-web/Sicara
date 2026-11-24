"use client";
import {PageReveal} from '@/components/ui/page-reveal';
import {FlaskConical} from '@/components/ui/icons';
import {TestFunds} from '@/features/test-funds/components/test-funds';
import {useLoanClient} from '../hooks/use-loan-client';
import {LoanJourney} from './loan-journey';
import {ClientSetup} from './client-setup';

export function LoanApp(){
 const client=useLoanClient(),status=client.status,journey=status?.journey;
 return <div className="mx-auto w-full max-w-[920px]"><PageReveal>
  <div className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-3 px-1">
   <div>
    <h1 className="text-[28px] font-bold tracking-[-0.045em] text-[#edf0f5] sm:text-[34px]">{journey?'Your loan':'Borrow against your ZEC.'}</h1>
    <p className="mt-1.5 text-[15px] text-[#a7b0c6]">Shielded collateral. Confidential borrowing. No bridge, no custodian.</p>
   </div>
   <div className="flex items-center gap-1">
    <span className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-white/10 bg-black/30 px-3 text-[12px] font-semibold text-[#c7cbd6]"><FlaskConical size={13}/>Testnet</span>
    <TestFunds/>
   </div>
  </div>
  {journey&&status?<LoanJourney journey={journey} status={status} client={client}/>:<ClientSetup local={client.local} connecting={client.connecting} unsupported={!!status&&!journey}/>}
  <p className="mt-6 text-center text-[12px] leading-5 text-[#7f8aa6]">Testnet only. cUSDC is a valueless test token. Not audited.</p>
 </PageReveal></div>;
}
