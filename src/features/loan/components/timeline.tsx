import {Tick,X} from '@/components/ui/icons';
import type {LoanView} from '../model/view';

/** Where the loan is, at a glance. The full list on wide screens; a progress line on phones. */
export function Timeline({steps,unpaid}:{steps:LoanView['steps'];unpaid:boolean}){
 const at=steps.findIndex(s=>s.state==='current'),doneCount=steps.filter(s=>s.state==='done').length;
 const current=at>=0?steps[at]:steps[steps.length-1];
 return <>
  <div className="lg:hidden" aria-hidden="true">
   <div className="flex items-baseline justify-between text-xs"><span className="font-semibold text-[#c9d2ea]">{current.title}</span><span className="text-[#8f9ab4]">{at>=0?`Step ${at+1} of ${steps.length}`:'All steps done'}</span></div>
   <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/[0.07]"><div className={`h-full rounded-full transition-[width] duration-700 ${unpaid?'bg-rose-300/70':'bg-[#8798ff]'}`} style={{width:`${Math.max(6,(doneCount+(at>=0?0.5:0))/steps.length*100)}%`}}/></div>
  </div>
  <ol aria-label="Loan steps" className="hidden lg:block">
   {steps.map((step,i)=>{
    const last=i===steps.length-1;
    return <li key={step.id} aria-current={step.state==='current'?'step':undefined} className="relative flex gap-3.5 pb-6 last:pb-0">
     {!last&&<span aria-hidden="true" className={`absolute left-[13px] top-8 h-[calc(100%-28px)] w-px ${step.state==='done'||step.state==='missed'?'bg-[#8798ff]/45':'bg-white/[0.09]'}`}/>}
     <span aria-hidden="true" className={`relative flex size-[27px] shrink-0 items-center justify-center rounded-full text-[11px] font-bold ${step.state==='done'?'bg-[#8798ff]/18 text-[#b9c3ff]':step.state==='missed'?'bg-rose-300/12 text-rose-200':step.state==='current'?unpaid&&['default','claim'].includes(step.id)?'bg-rose-300/15 text-rose-200 ring-1 ring-rose-300/60':'bg-[#8798ff]/20 text-white ring-1 ring-[#8798ff]':'border border-white/[0.12] text-[#7f8aa6]'}`}>
      {step.state==='done'?<Tick size={12}/>:step.state==='missed'?<X size={11}/>:i+1}
      {step.state==='current'&&<span className="absolute inset-0 animate-ping rounded-full ring-1 ring-[#8798ff]/40 motion-reduce:hidden"/>}
     </span>
     <span className={`pt-1 text-[13px] leading-5 ${step.state==='current'?'font-semibold text-white':step.state==='done'?'text-[#aeb7cc]':step.state==='missed'?'text-rose-200/80':'text-[#7f8aa6]'}`}>{step.title}<span className="sr-only">{step.state==='done'?' (done)':step.state==='missed'?' (missed)':step.state==='current'?' (now)':''}</span></span>
    </li>;
   })}
  </ol>
 </>;
}
