"use client";
import {useEffect,useRef,useState} from 'react';
import type {ClientStatus} from '@sicara/model/status';
import type {FreshJourney} from '@sicara/model/fresh-journey';
import {focusRing,primaryButton} from '@/components/ui/control-styles';
import {ChevronDown,ExternalLink,LoaderCircle,Terminal} from '@/components/ui/icons';
import {loanView,type ViewAction} from '../model/view';
import {zec} from '../model/amount';
import type {LoanClient} from '../hooks/use-loan-client';
import {Timeline} from './timeline';
import {WalletStep} from './wallet-step';
import {CopyText} from './copy-text';
import {ClientLine,StepSummary} from './step-summary';
import {card,summary} from './styles';

const date=(seconds:number)=>new Date(seconds*1000).toLocaleString(undefined,{weekday:'short',hour:'numeric',minute:'2-digit'});
// The pool's limit: half the minimum collateral, in cUSDC's 6 decimals, less the 2% interest.
const limit=(collateralZats?:number)=>collateralZats?(Math.floor((collateralZats-100_000)/2*10_000/10_200/10_000)/100).toFixed(2):null;

function useNow(){const [now,setNow]=useState(0);useEffect(()=>{const tick=()=>setNow(Date.now()/1000),first=setTimeout(tick,0),timer=setInterval(tick,30_000);return()=>{clearTimeout(first);clearInterval(timer);};},[]);return now;}

/** A second press within a few seconds confirms, so a recovery action is never one slip away. */
function ConfirmAction({item,disabled,onRun}:{item:ViewAction;disabled:boolean;onRun:()=>void}){
 const [armed,setArmed]=useState(false);
 useEffect(()=>{if(!armed)return;const t=setTimeout(()=>setArmed(false),4000);return()=>clearTimeout(t);},[armed]);
 return <div className="space-y-1.5">
  <button type="button" disabled={disabled} onClick={()=>{if(armed){setArmed(false);onRun();}else setArmed(true);}} className={`min-h-10 w-full rounded-full border px-4 text-[13px] font-semibold transition-colors disabled:opacity-50 ${armed?'border-amber-200/50 bg-amber-200/10 text-amber-100':'border-white/10 text-[#cfd6ea] hover:bg-white/5'} ${focusRing}`}>{armed?'Press again to confirm':item.label}</button>
  {item.hint&&<p className="px-1 text-[12px] leading-5 text-[#8f9ab4]">{item.hint}</p>}
 </div>;
}

function Facts({journey,status,now}:{journey:FreshJourney;status:ClientStatus;now:number}){
 const deadlines=journey.wallet?.deadlines,max=limit(journey.collateralZats);
 const signer=(name:string,state:'online'|'offline')=><span className="inline-flex items-center gap-1.5"><span className={`size-1.5 rounded-full ${state==='online'?'bg-emerald-300':'bg-[#5d6680]'}`}/>{name}</span>;
 const rows:[string,React.ReactNode][]=[
  ['Collateral',journey.collateralZats?<>{zec(journey.collateralZats)} ZEC <span className="text-[#8f9ab4]">· shielded</span></>:'—'],
  ['Borrow up to',max?`${max} cUSDC`:'—'],
  ['Interest','2% flat'],
  ['Repay by',deadlines?<span className={now>=deadlines.repayBy&&!['repaid','settled','complete','returned','return-pending','settlement-pending'].includes(journey.phase)?'text-amber-200':''}>{date(deadlines.repayBy)}</span>:<span className="text-[#8f9ab4]">Set when the loan opens</span>],
  ['Signers',<span key="s" className="flex gap-3">{signer('Co-signer',status.services.cosigner)}{signer('Lender',status.services.lender)}</span>],
 ];
 return <dl className="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-3">{rows.map(([label,value])=><div key={label} className="min-w-0"><dt className="text-[11.5px] font-semibold uppercase tracking-[0.08em] text-[#7f8aa6]">{label}</dt><dd className="mt-1 text-[14px] font-semibold text-[#e3e7f3]">{value}</dd></div>)}</dl>;
}

function Details({journey}:{journey:FreshJourney}){
 const txs:[string,string|null|undefined][]=[['Deposit',journey.depositTxid],['Return',journey.returnTxid],['Backup refund',journey.refundTxid],['Lender claim',journey.claimTxid]];
 return <details className={`${card} group px-5 py-1 sm:px-6`}>
  <summary className={`${summary} min-h-14 justify-between text-[14px] font-semibold text-[#c9d2ea] ${focusRing}`}>Loan details<ChevronDown size={16} className="text-[#8f9ab4] transition-transform group-open:rotate-180"/></summary>
  <div className="space-y-4 pb-5 text-[13px] text-[#a7b0c6]">
   {txs.filter(([,id])=>id).map(([label,id])=><div key={label}><p className="mb-1.5 text-[12px] font-semibold text-[#8f9ab4]">{label} · Zcash testnet</p><CopyText text={id!} label={`${label.toLowerCase()} transaction`} small/></div>)}
   {journey.pool&&<p>Loan market <a href={`https://sepolia.etherscan.io/address/${journey.pool}`} target="_blank" rel="noreferrer" className={`inline-flex items-center gap-1 font-mono text-[12px] text-[#c4cbff] underline-offset-4 hover:underline ${focusRing}`}>{journey.pool.slice(0,10)}…{journey.pool.slice(-6)}<ExternalLink size={11}/></a></p>}
   {journey.anchorEvidence&&<p className="leading-5">Your collateral’s Zcash root was confirmed by {journey.anchorEvidence.operators.join(' and ')}, and used by a mined transaction at block {journey.anchorEvidence.evidenceHeight.toLocaleString()}.</p>}
   {journey.maturity&&<p className="leading-5">Time lock opens at Zcash block {journey.maturity.toLocaleString()}{journey.expiry?`; the direct return closes at block ${journey.expiry.toLocaleString()}`:''}.</p>}
   <div><p className="mb-1.5 text-[12px] font-semibold text-[#8f9ab4]">Loan id</p><CopyText text={journey.session} label="loan id" small/></div>
  </div>
 </details>;
}

export function LoanJourney({journey,status,client}:{journey:FreshJourney;status:ClientStatus;client:LoanClient}){
 const now=useNow(),view=loanView(journey,now),working=status.check.state==='running',failed=status.check.state==='failed';
 const unpaid=view.steps.some(s=>s.id==='default');
 const blockedByWallets=view.wallet==='bind'&&view.primary?.action==='borrow';
 // Waiting steps check the chains by themselves, so nobody has to keep pressing refresh.
 // The client object changes on every status poll, so the timer reads it through a ref.
 const check=useRef(client.check);useEffect(()=>{check.current=client.check;});
 useEffect(()=>{if(!view.poll)return;const poll=view.poll,t=setInterval(()=>void check.current(poll),poll==='confirm-return'?20_000:30_000);return()=>clearInterval(t);},[view.poll]);
 return <div className="grid gap-4 lg:grid-cols-[236px_minmax(0,1fr)] lg:gap-6">
  <aside className={`${card} self-start p-5 lg:sticky lg:top-6 lg:p-6`}><Timeline steps={view.steps} unpaid={unpaid}/></aside>
  <div className="min-w-0 space-y-4">
   <section aria-label="Your loan" className={`${card} p-5 sm:p-7`}>
    <StepSummary view={view} checksItself/>
    {journey.fundingAddress&&['fund-wallet','funding-pending'].includes(journey.phase)&&<div className="mt-5 space-y-2.5">
     <p className="text-[13.5px] text-[#c9d2ea]">Send at least <span className="font-semibold text-white">{zec((journey.collateralZats??200_000)+26_000)} test ZEC</span> to your loan wallet, in up to three payments:</p>
     <CopyText text={journey.fundingAddress} label="loan wallet address"/>
     <a href={`https://fauzec.com/?address=${encodeURIComponent(journey.fundingAddress)}`} target="_blank" rel="noopener noreferrer" className={`inline-flex min-h-9 items-center gap-1 text-[13px] font-semibold text-[#c4cbff] underline-offset-4 hover:underline ${focusRing}`}>Get test ZEC from a faucet<ExternalLink size={12}/></a>
    </div>}
    {view.approval&&<div className="mt-5 space-y-2.5 rounded-2xl border border-amber-200/15 bg-amber-200/[0.04] p-4">
     <p className="flex items-center gap-2 text-[13.5px] font-semibold text-amber-100"><Terminal size={16}/>Run this in your terminal, check what it shows, then approve</p>
     <CopyText text={view.approval.command} label="approval command"/>
    </div>}
    {(view.wallet||blockedByWallets)&&journey.wallet&&journey.actionsEnabled&&!view.done&&<div className="mt-5"><WalletStep session={journey.session} wallet={journey.wallet} busy={working||client.sending} onBind={client.bindWallet} onAttest={client.attestWallet} onReport={client.reportWalletTx}/></div>}
    {view.primary&&journey.actionsEnabled&&<button type="button" disabled={working||client.sending||blockedByWallets} onClick={()=>void client.act(view.primary!.action)} className={`${primaryButton} mt-6`}>{working||client.sending?<><LoaderCircle size={18} className="animate-spin motion-reduce:animate-none"/>Working…</>:view.primary.label}</button>}
    {blockedByWallets&&<p className="mt-2 text-center text-[12.5px] text-[#8f9ab4]">Connect both wallets first.</p>}
    <ClientLine text={journey.step} state={working?'working':failed?'failed':'idle'} live/>
    {client.error&&<p role="alert" className="mt-3 text-[13px] leading-5 text-amber-200">{client.error}</p>}
    {view.secondary.length>0&&journey.actionsEnabled&&<details className="group mt-4">
     <summary className={`${summary} min-h-10 gap-1.5 text-[13px] font-semibold text-[#a7b0c6] hover:text-white ${focusRing}`}>Other options<ChevronDown size={14} className="transition-transform group-open:rotate-180"/></summary>
     <div className="mt-3 space-y-3">{view.secondary.map(item=><ConfirmAction key={item.action} item={item} disabled={working||client.sending} onRun={()=>void client.act(item.action)}/>)}</div>
    </details>}
   </section>
   <section aria-label="Loan terms" className={`${card} p-5 sm:p-6`}><Facts journey={journey} status={status} now={now}/></section>
   <Details journey={journey}/>
  </div>
 </div>;
}
