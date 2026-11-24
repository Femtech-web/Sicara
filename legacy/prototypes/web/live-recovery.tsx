"use client";
import {useState} from 'react';
import type {LiveLoan,RecoveryAction} from '@sicara/model/live-loan';
import {focusRing,primaryButton} from '@/components/ui/control-styles';
const copy={unchecked:'Verify the saved loan against both chains.', 'waiting-transition':'Wait for ten confirmations of the frozen default.',prepare:'Default confirmed. Prepare the exact lender claim.',sign:'Claim prepared. Verify debt and sign the saved claim.',broadcast:'Claim signed. Submit the exact saved transaction, then verify both recipients.',confirm:'Claim submitted. Wait for confirmations, then verify the lender receipt and borrower surplus.',complete:'Lender receipt, borrower surplus and spent escrow verified.',blocked:'Verification stopped. Preserve this session and refresh before retrying.'};
export function LiveRecovery({loan,running,onAction}:{loan:LiveLoan;running:boolean;onAction:(action:RecoveryAction)=>void}){
 const [confirmed,setConfirmed]=useState(false);
 const next=loan.phase==='prepare'?'prepare':loan.phase==='sign'?'sign':loan.phase==='broadcast'?'broadcast':loan.phase==='waiting-transition'&&loan.transitionConfirmations===0&&loan.tip!==null&&loan.tip>=loan.maturity?'transition':null;
 const button='min-h-10 w-full rounded-full border border-white/10 px-4 text-xs font-bold disabled:opacity-50';
 return <section aria-label="Funded test loan" className="space-y-3 rounded-2xl border border-white/10 p-4">
  <div><h3 className="text-sm font-bold">Funded test loan</h3><p className="mt-1 text-xs leading-5 text-[#9ba8c0]">Existing unpaid loan · valueless test assets. This uses the same-host recovery runner, not independently operated signing services.</p></div>
  <dl className="grid grid-cols-2 gap-2 text-xs"><dt className="text-[#9ba8c0]">Loan</dt><dd className="text-right">{loan.session.slice(0,8)}…</dd><dt className="text-[#9ba8c0]">Zcash height</dt><dd className="text-right">{loan.tip?.toLocaleString()??'Not checked'}</dd><dt className="text-[#9ba8c0]">Maturity</dt><dd className="text-right">{loan.maturity.toLocaleString()}</dd><dt className="text-[#9ba8c0]">Default confirmations</dt><dd className="text-right">{loan.transitionConfirmations} / 10</dd></dl>
  <p role="status" className="text-xs leading-5 text-[#bdc9e0]">{running?'Checking the pinned loan. Do not start another runner.':copy[loan.phase]}</p>
  <p className="break-all font-mono text-[10px] text-[#8794ad]">Default: {loan.defaultTxid}{loan.claimTxid&&<><br/>Claim: {loan.claimTxid}</>}</p>
  {loan.verifiedAt&&<p className="text-[10px] text-[#8794ad]">Last verified: {new Date(loan.verifiedAt).toLocaleTimeString()}</p>}
  <button className={`${button} ${focusRing}`} disabled={running} onClick={()=>onAction('refresh')}>Verify chains / refresh</button>
  {loan.actionsEnabled&&loan.phase!=='complete'&&<><label className="flex items-start gap-2 text-xs leading-5 text-[#aab8d0]"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)} className="mt-1 size-4 accent-[#b6baff]"/>I am operating this isolated test loan. Recovery may sign or send its saved testnet transactions.</label>{next&&<button className={`${primaryButton} min-h-11 text-xs`} disabled={running||!confirmed} onClick={()=>onAction(next)}>{next==='transition'?'Submit frozen default':next==='prepare'?'Prepare lender claim':next==='sign'?'Verify and sign claim':'Submit saved claim'}</button>}{(loan.phase==='broadcast'||loan.phase==='confirm')&&<button className={`${button} ${focusRing}`} disabled={running||!confirmed} onClick={()=>onAction('confirm')}>Verify lender receipt and borrower surplus</button>}</>}
  {loan.phase==='complete'&&<p className="text-xs text-emerald-300">Lender receipt ✓ · Borrower surplus ✓ · Escrow spent ✓</p>}
  <p className="text-[10px] leading-4 text-[#8794ad]">Fixed public-minimum recovery test. This does not repay cUSDC debt or establish fair liquidation economics. No new deposits are enabled.</p>
 </section>;
}
