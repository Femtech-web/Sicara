"use client";
import {useMemo,useRef,useState} from 'react';
import Link from 'next/link';
import {loanChecks,relayCheck,runCheck,type Check,type CheckResult,type Inclusion,type LoanRecord,type Outcome} from '@sicara/model/public-evidence';
import {publicChains} from '@sicara/model/public-chains';
import {focusRing} from '@/components/ui/control-styles';
import {ArrowRight,ChevronDown,LoaderCircle,Question,ShieldCheck,Tick,X} from '@/components/ui/icons';
import {card,summary} from '@/features/loan/components/styles';
import {OutcomeChip} from './outcome-chip';

export type CheckedLoan={id:string;title:string;outcome:Outcome;borrowed:string;date:string;record:LoanRecord;proofs:Inclusion[]};
type Group={id:string;title:string;loan?:CheckedLoan;checks:Check[]};
type Status=CheckResult|{state:'running'};

function StateIcon({status}:{status?:Status}){
 const base='mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full';
 if(!status)return <span aria-hidden="true" className={`${base} border border-white/[0.14]`}/>;
 if(status.state==='running')return <LoaderCircle aria-hidden="true" size={20} className="mt-0.5 shrink-0 animate-spin text-[#aeb9ff] motion-reduce:animate-none"/>;
 if(status.state==='pass')return <span aria-hidden="true" className={`${base} bg-emerald-300/15 text-emerald-200`}><Tick size={12}/></span>;
 if(status.state==='fail')return <span aria-hidden="true" className={`${base} bg-rose-300/15 text-rose-200`}><X size={12}/></span>;
 return <span aria-hidden="true" className={`${base} bg-amber-300/12 text-amber-200`}><Question size={13}/></span>;
}
const spoken={pass:'passed',fail:'failed',unavailable:'couldn’t be checked',running:'checking'} as const;

function Row({check,status}:{check:Check;status?:Status}){
 const links=status&&'links' in status?status.links??[]:[];
 return <li className="flex gap-3 border-t border-white/[0.06] py-3.5 first:border-0 first:pt-0">
  <StateIcon status={status}/>
  <div className="min-w-0 flex-1">
   <p className="text-[14px] font-semibold leading-5 text-[#e3e7f3]">{check.title}<span className="sr-only">: {status?spoken[status.state]:'not checked yet'}</span></p>
   <p className={`mt-1 text-[13px] leading-5 ${status?.state==='fail'?'text-rose-200':status?.state==='unavailable'?'text-amber-200/90':'text-[#a1abc1]'}`}>
    {status&&'detail' in status?status.detail:<span className="text-[#7f8aa6]">{check.chain==='zcash'?'Read from Seam’s relay on Base Sepolia.':'Read from public Sepolia nodes.'}</span>}
   </p>
   {links.length>0&&(links.length>3
    ?<details className="group mt-1.5"><summary className={`${summary} min-h-8 gap-1 text-[12.5px] font-semibold text-[#aeb9ff] ${focusRing}`}>{links.length} transactions<ChevronDown size={12} className="transition-transform group-open:rotate-180"/></summary>
      <ul className="mt-1 grid gap-x-5 sm:grid-cols-2">{links.map(l=><li key={l.href}><a href={l.href} target="_blank" rel="noopener noreferrer" className={`inline-flex min-h-8 items-center text-[12.5px] text-[#c4cbff] underline-offset-4 hover:underline ${focusRing}`}>{l.label}</a></li>)}</ul></details>
    :<p className="mt-1 flex flex-wrap gap-x-4">{links.map(l=><a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer" className={`inline-flex min-h-8 items-center text-[12.5px] font-semibold text-[#c4cbff] underline-offset-4 hover:underline ${focusRing}`}>{l.label}</a>)}</p>)}
  </div>
 </li>;
}

/** Runs every claim against public chains from this browser, four at a time, and shows each result as it lands. */
export function LiveChecks({loans}:{loans:CheckedLoan[]}){
 const groups=useMemo<Group[]>(()=>[{id:'relay',title:'Seam’s Zcash relay',checks:[relayCheck]},...loans.map(l=>({id:l.id,title:l.title,loan:l,checks:loanChecks(l.record,l.proofs)}))],[loans]);
 const all=groups.flatMap(g=>g.checks),[results,setResults]=useState<Record<string,Status>>({}),[running,setRunning]=useState(false),generation=useRef(0);
 const done=all.filter(c=>results[c.id]&&results[c.id].state!=='running'),count=(s:CheckResult['state'])=>done.filter(c=>results[c.id].state===s).length;
 const started=Object.keys(results).length>0;
 async function run(){
  const mine=++generation.current,reader=publicChains(),queue=[...all];setRunning(true);setResults({});
  const worker=async()=>{for(let c=queue.shift();c;c=queue.shift()){
   if(generation.current!==mine)return;
   setResults(r=>({...r,[c.id]:{state:'running'}}));const result=await runCheck(c,reader);
   if(generation.current===mine)setResults(r=>({...r,[c.id]:result}));
  }};
  await Promise.all([worker(),worker(),worker(),worker()]);
  if(generation.current===mine)setRunning(false);
 }
 const headline=!started?`${all.length} claims, checked from this browser`:running?`Checking… ${done.length} of ${all.length}`:`${count('pass')} passed · ${count('fail')} failed · ${count('unavailable')} couldn’t be checked`;
 return <div>
  <div className={`${card} p-5 sm:p-7`}>
   <div className="flex flex-wrap items-center justify-between gap-5">
    <div className="min-w-0 max-w-xl">
     <p aria-live="polite" className="flex items-center gap-2 text-[17px] font-semibold text-white"><ShieldCheck size={18} className="text-[#aeb9ff]"/>{headline}</p>
     <p className="mt-1.5 text-[13px] leading-5 text-[#8f9ab4]">Sepolia through public nodes, Zcash through Seam’s relay on Base Sepolia. No keys, no accounts, no Sicara server. A check that gets no answer says so, and never counts as a pass.</p>
    </div>
    <button type="button" onClick={()=>void run()} disabled={running} className={`inline-flex min-h-12 items-center justify-center gap-2 rounded-full bg-[#e7eaff] px-6 text-[15px] font-extrabold text-[#181c33] transition-colors hover:bg-white disabled:bg-white/[0.08] disabled:text-[#a7b0c6] ${focusRing}`}>
     {running?<><LoaderCircle size={17} className="animate-spin motion-reduce:animate-none"/>Checking</>:started?'Check again':'Run every check'}
    </button>
   </div>
   {started&&<div className="mt-5 h-1 overflow-hidden rounded-full bg-white/[0.07]" aria-hidden="true"><div className={`h-full rounded-full transition-[width] duration-300 ${count('fail')?'bg-rose-300/80':'bg-emerald-300/80'}`} style={{width:`${done.length/all.length*100}%`}}/></div>}
  </div>
  <div className="mt-4 grid gap-4 lg:grid-cols-2">
   {groups.map(g=>{
    const passed=g.checks.filter(c=>results[c.id]?.state==='pass').length;
    return <section key={g.id} aria-labelledby={`check-${g.id}`} className={`${card} p-5 sm:p-6 ${g.loan?'':'lg:col-span-2'}`}>
     <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
      <h3 id={`check-${g.id}`} className="text-[16px] font-semibold text-white">{g.title}</h3>
      {g.loan&&<><OutcomeChip outcome={g.loan.outcome}/><span className="text-[12.5px] text-[#8f9ab4]">{g.loan.borrowed} cUSDC · {g.loan.date}</span></>}
      <span className="ml-auto flex items-center gap-4 text-[12.5px]">
       {started&&<span className="text-[#a7b0c6]">{passed} of {g.checks.length} passed</span>}
       {g.loan&&<Link href={`/replay#${g.loan.id}`} className={`inline-flex min-h-8 items-center gap-1 font-semibold text-[#c4cbff] hover:text-white ${focusRing}`}>Replay<ArrowRight size={12}/></Link>}
      </span>
     </div>
     <ul>{g.checks.map(c=><Row key={c.id} check={c} status={results[c.id]}/>)}</ul>
    </section>;
   })}
  </div>
 </div>;
}
