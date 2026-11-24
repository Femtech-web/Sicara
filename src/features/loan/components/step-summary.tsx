import {Hourglass,LoaderCircle,WarningCircle} from '@/components/ui/icons';
import type {LoanView,Tone} from '../model/view';

export const tones:Record<Tone,string>={progress:'bg-[#8798ff]/14 text-[#c4cbff]',waiting:'bg-sky-300/10 text-sky-200',attention:'bg-amber-300/12 text-amber-200',success:'bg-emerald-300/12 text-emerald-200',unpaid:'bg-rose-300/12 text-rose-200'};

/** The status, title and explanation of the current step, the same on a live loan and in a replay. */
export function StepSummary({view,checksItself=false}:{view:LoanView;checksItself?:boolean}){
 const at=view.steps.findIndex(s=>s.state==='current');
 return <>
  <div className="flex flex-wrap items-center justify-between gap-2">
   <span className={`inline-flex min-h-7 items-center rounded-full px-3 text-[12.5px] font-semibold ${tones[view.status.tone]}`}>{view.status.label}</span>
   {at>=0&&<span className="hidden text-[12.5px] text-[#8f9ab4] lg:inline">Step {at+1} of {view.steps.length}</span>}
  </div>
  <h2 className="mt-5 text-[24px] font-bold leading-tight tracking-[-0.03em] text-white sm:text-[27px]">{view.done?view.status.label:view.current.title}</h2>
  <p className="mt-2.5 text-[15px] leading-6 text-[#b2bbd0]">{view.current.body}</p>
  {view.current.wait&&<p className="mt-4 flex items-start gap-2 text-[13.5px] leading-5 text-sky-200/90"><Hourglass size={16} className="mt-0.5 shrink-0"/>{view.current.wait}{checksItself&&view.poll&&' This page checks by itself.'}</p>}
 </>;
}

/** What the borrower's own client last reported. */
export function ClientLine({text,state='idle',live=false}:{text:string;state?:'idle'|'working'|'failed';live?:boolean}){
 return <p role={live?'status':undefined} aria-live={live?'polite':undefined} className={`mt-5 flex items-start gap-2 border-t border-white/[0.07] pt-4 text-[12.5px] leading-5 ${state==='failed'?'text-amber-200':'text-[#8f9ab4]'}`}>
  {state==='working'?<LoaderCircle size={14} className="mt-0.5 shrink-0 animate-spin motion-reduce:animate-none"/>:state==='failed'?<WarningCircle size={14} className="mt-0.5 shrink-0"/>:<span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-emerald-300/80"/>}
  <span><span className="font-semibold text-[#a7b0c6]">Your client:</span> {text}</span>
 </p>;
}
