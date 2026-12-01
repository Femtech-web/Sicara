"use client";
import {useEffect,useMemo,useState} from 'react';
import Link from 'next/link';
import type {LoanRecord,Outcome} from '@sicara/model/public-evidence';
import {focusRing} from '@/components/ui/control-styles';
import {ChevronDown,ChevronLeft,ChevronRight,Pause,Play,SkipBack,SkipForward,Terminal} from '@/components/ui/icons';
import {Timeline} from '@/features/loan/components/timeline';
import {ClientLine,StepSummary} from '@/features/loan/components/step-summary';
import {card,summary} from '@/features/loan/components/styles';
import {actorLabels,elapsed,nextStep,previousStep,replayFrames,type Frame,type Replay} from '../model/replay';
import {OutcomeChip} from './outcome-chip';
import {TxLink} from './page-head';

export type ReplayLoan={id:string;title:string;summary:string;outcome:Outcome;borrowed:string;date:string;record:LoanRecord;replay:Replay};
// In the viewer's own time zone, like the dates the loan screens show.
const local=(s:number)=>new Date(s*1000).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'});
const control=`inline-flex size-11 shrink-0 items-center justify-center rounded-full border border-white/10 bg-white/[0.035] text-[#c9d2ea] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-35 ${focusRing}`;

function Picker({loans,selected,onSelect}:{loans:(ReplayLoan&{moments:number;span:number})[];selected:string;onSelect:(id:string)=>void}){
 return <div role="radiogroup" aria-label="Recorded loans" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
  {loans.map(l=>{const on=l.id===selected;return <button key={l.id} type="button" role="radio" aria-checked={on} onClick={()=>onSelect(l.id)} className={`rounded-2xl border p-4 text-left transition-colors ${on?'border-[#8798ff]/70 bg-[#8798ff]/[0.08]':'border-white/[0.09] bg-[#080a10]/60 hover:border-white/20'} ${focusRing}`}>
   <span className="flex items-center justify-between gap-2"><OutcomeChip outcome={l.outcome}/><span className="text-[12px] text-[#7f8aa6]">{l.date}</span></span>
   <span className="mt-2.5 block text-[15px] font-semibold leading-5 text-white">{l.title}</span>
   <span className="mt-1.5 block text-[12.5px] leading-5 text-[#8f9ab4]">{l.borrowed} cUSDC · {elapsed(l.span)} · {l.moments} moments</span>
  </button>;})}
 </div>;
}

function Screen({frame,previous,start}:{frame:Frame;previous?:Frame;start:number}){
 const gap=previous?frame.at-previous.at:0,view=frame.view;
 return <section aria-label="What the borrower saw" className={`${card} p-5 sm:p-7`}>
  <div className="mb-5 flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] pb-4 text-[12.5px]">
   <span className="inline-flex min-h-7 items-center gap-2 rounded-full bg-white/[0.05] px-3 font-semibold text-[#d3daeb]"><span className="size-1.5 rounded-full bg-[#8798ff]"/>{actorLabels[frame.actor]}</span>
   <span className="text-[#8f9ab4]"><time dateTime={new Date(frame.at*1000).toISOString()} suppressHydrationWarning>{local(frame.at)}</time> · {elapsed(frame.at-start)} in{gap>600&&<span className="ml-2 rounded-full bg-sky-300/10 px-2 py-0.5 font-semibold text-sky-200">{elapsed(gap)} later</span>}</span>
  </div>
  {frame.resumed&&<p className="mb-4 text-[12.5px] font-semibold text-amber-200">After the borrower pressed Resume</p>}
  <StepSummary view={view}/>
  {view.approval&&<div className="mt-5 rounded-2xl border border-amber-200/15 bg-amber-200/[0.04] p-4"><p className="flex items-center gap-2 text-[13.5px] font-semibold text-amber-100"><Terminal size={16}/>Approved in the borrower’s terminal</p><code className="mt-2 block font-mono text-[12px] text-[#c9d2ea] [overflow-wrap:anywhere]">{view.approval.command}</code></div>}
  {view.primary&&<p className="mt-6 flex min-h-12 items-center justify-center gap-2.5 rounded-full border border-dashed border-white/15 px-4 text-center text-[14.5px] font-semibold text-[#d3daeb]"><span className="text-[11px] font-bold uppercase tracking-[0.1em] text-[#7f8aa6]">Button</span>{view.primary.label}</p>}
  <ClientLine text={frame.journey.step}/>
 </section>;
}

/** Plays a recorded run back through the borrower's own screens, with each transaction at the moment it happened. */
export function ReplayPlayer({loans}:{loans:ReplayLoan[]}){
 const built=useMemo(()=>loans.map(l=>{const r=replayFrames(l.replay,l.record);return {...l,...r,moments:r.frames.length,span:r.frames.at(-1)!.at-r.frames[0].at};}),[loans]);
 const [selected,setSelected]=useState(loans[0].id),[index,setIndex]=useState(0),[playing,setPlaying]=useState(false),[fast,setFast]=useState(false);
 const loan=built.find(l=>l.id===selected)??built[0],frames=loan.frames,frame=frames[index],last=frames.length-1;
 const choose=(id:string)=>{setSelected(id);setIndex(0);setPlaying(false);try{history.replaceState(null,'',`#${id}`);}catch{/* The address bar is only a convenience. */}};
 // A link such as /replay#default opens that loan.
 useEffect(()=>{
  const pick=()=>{const id=location.hash.slice(1);if(loans.some(l=>l.id===id)){setSelected(id);setIndex(0);setPlaying(false);}};
  const t=setTimeout(pick,0);addEventListener('hashchange',pick);
  return()=>{clearTimeout(t);removeEventListener('hashchange',pick);};
 },[loans]);
 useEffect(()=>{if(!playing)return;if(index>=last){const t=setTimeout(()=>setPlaying(false),0);return()=>clearTimeout(t);}const t=setTimeout(()=>setIndex(i=>Math.min(i+1,last)),fast?450:1600);return()=>clearTimeout(t);},[playing,index,last,fast]);
 const go=(i:number)=>setIndex(Math.max(0,Math.min(last,i)));
 const keys=(e:React.KeyboardEvent)=>{
  if((e.target as HTMLElement).tagName==='INPUT')return;
  if(e.key==='ArrowRight'){e.preventDefault();go(e.shiftKey?nextStep(frames,index):index+1);}
  else if(e.key==='ArrowLeft'){e.preventDefault();go(e.shiftKey?previousStep(frames,index):index-1);}
  else if(e.key===' '&&(e.target as HTMLElement).tagName!=='BUTTON'){e.preventDefault();setPlaying(p=>!p);}
 };
 const sofar=frames.slice(0,index+1).flatMap(f=>f.txs),unpaid=frame.view.steps.some(s=>s.id==='default');
 return <div>
  <Picker loans={built} selected={loan.id} onSelect={choose}/>
  <p className="mt-4 px-1 text-[13.5px] leading-6 text-[#a1abc1]">{loan.summary}{loan.unusedOffers>0&&` Before it went through, the lender took back ${loan.unusedOffers} unused ${loan.unusedOffers===1?'offer':'offers'} from earlier attempts, each leaving the collateral unpledged.`}</p>
  <div onKeyDown={keys} className="mt-5 grid gap-4 lg:grid-cols-[236px_minmax(0,1fr)_272px] lg:gap-5">
   <aside className={`${card} self-start p-5 lg:sticky lg:top-6 lg:p-6`}><Timeline steps={frame.view.steps} unpaid={unpaid}/></aside>
   <div className="min-w-0 space-y-4">
    <Screen frame={frame} previous={frames[index-1]} start={frames[0].at}/>
    <div className={`${card} p-4 sm:p-5`} role="group" aria-label="Replay controls">
     <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-between">
      <div className="flex items-center gap-2">
       <button type="button" className={control} onClick={()=>go(previousStep(frames,index))} disabled={index===0} aria-label="Previous step"><SkipBack size={16}/></button>
       <button type="button" className={control} onClick={()=>go(index-1)} disabled={index===0} aria-label="Previous moment"><ChevronLeft size={16}/></button>
       <button type="button" className={`${control} size-12 bg-[#e7eaff] text-[#181c33] hover:bg-white hover:text-[#181c33]`} onClick={()=>{if(index>=last)setIndex(0);setPlaying(p=>!p);}} aria-label={playing?'Pause':'Play'}>{playing?<Pause size={18}/>:<Play size={18}/>}</button>
       <button type="button" className={control} onClick={()=>go(index+1)} disabled={index===last} aria-label="Next moment"><ChevronRight size={16}/></button>
       <button type="button" className={control} onClick={()=>go(nextStep(frames,index))} disabled={index===last} aria-label="Next step"><SkipForward size={16}/></button>
      </div>
      <button type="button" onClick={()=>setFast(f=>!f)} aria-pressed={fast} className={`min-h-9 rounded-full border px-3 text-[12.5px] font-semibold ${fast?'border-[#8798ff]/60 text-white':'border-white/10 text-[#a7b0c6]'} ${focusRing}`}>{fast?'Fast':'Normal speed'}</button>
     </div>
     <label className="mt-4 block">
      <span className="flex justify-between text-[12px] text-[#8f9ab4]"><span>Moment {index+1} of {frames.length}</span><span className="hidden sm:inline">← → moments · Shift skips a step</span></span>
      <input type="range" min={0} max={last} value={index} onChange={e=>go(Number(e.target.value))} aria-valuetext={`Moment ${index+1} of ${frames.length}: ${frame.view.done?frame.view.status.label:frame.view.current.title}`} className="mt-2 w-full accent-[#8798ff]"/>
     </label>
    </div>
   </div>
   <aside className="space-y-4 self-start lg:sticky lg:top-6">
    <section aria-label="On chain at this moment" className={`${card} p-5`}>
     <h3 className="text-[13px] font-semibold uppercase tracking-[0.08em] text-[#7f8aa6]">On chain now</h3>
     {frame.txs.length?<ul className="mt-2">{frame.txs.map(t=><li key={t.href}><TxLink {...t}/></li>)}</ul>:<p className="mt-2 text-[13px] leading-5 text-[#8f9ab4]">No new transaction at this moment.</p>}
     <Link href="/verify" className={`mt-3 inline-flex min-h-9 items-center gap-1 text-[12.5px] font-semibold text-[#c4cbff] hover:text-white ${focusRing}`}>Check these yourself<ChevronRight size={12}/></Link>
    </section>
    <section aria-label="Transactions so far" className={`${card} p-5`}>
     <h3 className="text-[13px] font-semibold uppercase tracking-[0.08em] text-[#7f8aa6]">So far · {sofar.length}</h3>
     {sofar.length?<ol className="mt-2 max-h-72 overflow-y-auto pr-1">{sofar.map(t=><li key={t.href}><TxLink {...t}/></li>)}</ol>:<p className="mt-2 text-[13px] text-[#8f9ab4]">Nothing yet.</p>}
    </section>
   </aside>
  </div>
  <details className={`${card} group mt-4 px-5 py-1 sm:px-6`}>
   <summary className={`${summary} min-h-14 justify-between text-[14px] font-semibold text-[#c9d2ea] ${focusRing}`}>Every moment of this run ({frames.length})<ChevronDown size={16} className="text-[#8f9ab4] transition-transform group-open:rotate-180"/></summary>
   <ol className="pb-4">{frames.map((f,i)=><li key={i}><button type="button" onClick={()=>{go(i);setPlaying(false);}} aria-current={i===index?'step':undefined} className={`flex w-full flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-lg px-2 py-2 text-left text-[13px] hover:bg-white/[0.04] ${i===index?'bg-[#8798ff]/10':''} ${focusRing}`}>
    <span className="w-28 shrink-0 font-mono text-[11.5px] text-[#7f8aa6]">+{elapsed(f.at-frames[0].at)}</span>
    <span className="font-semibold text-[#d3daeb]">{f.view.done?f.view.status.label:f.view.current.title}</span>
    <span className="text-[#8f9ab4]">{actorLabels[f.actor]} · {f.journey.step}</span>
    {f.txs.length>0&&<span className="text-[#f6cd6a]">{f.txs.length} on chain</span>}
   </button></li>)}</ol>
  </details>
 </div>;
}
