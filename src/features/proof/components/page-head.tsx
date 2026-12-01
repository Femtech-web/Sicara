import type {ReactNode} from 'react';
import {ExternalLink} from '@/components/ui/icons';

export function PageHead({eyebrow,title,lede,children}:{eyebrow:string;title:ReactNode;lede:ReactNode;children?:ReactNode}){
 return <header className="px-1">
  <p className="text-xs font-semibold uppercase tracking-[0.16em] text-[#aeb9ff]">{eyebrow}</p>
  <h1 className="mt-3 max-w-3xl text-[34px] font-bold leading-[1.1] tracking-[-0.045em] text-[#edf0f5] sm:text-[46px]">{title}</h1>
  <p className="mt-5 max-w-2xl text-[15.5px] leading-7 text-[#a7b0c6]">{lede}</p>
  {children}
 </header>;
}

export function Section({id,eyebrow,title,lede,children}:{id:string;eyebrow?:string;title:string;lede?:ReactNode;children:ReactNode}){
 return <section id={id} aria-labelledby={`${id}-heading`} className="mt-16 scroll-mt-8">
  {eyebrow&&<p className="px-1 text-xs font-semibold uppercase tracking-[0.16em] text-[#7f8ba7]">{eyebrow}</p>}
  <h2 id={`${id}-heading`} className="mt-2 px-1 text-[24px] font-semibold tracking-[-0.03em] text-[#edf0f5] sm:text-[28px]">{title}</h2>
  {lede&&<p className="mt-3 max-w-2xl px-1 text-[14.5px] leading-7 text-[#a1abc1]">{lede}</p>}
  <div className="mt-6">{children}</div>
 </section>;
}

/** A transaction on one of the two chains, linking to its explorer. */
export function TxLink({label,chain,href}:{label:string;chain:'Zcash'|'Sepolia';href:string}){
 return <a href={href} target="_blank" rel="noopener noreferrer" className="group inline-flex min-h-9 items-center gap-2 rounded-lg text-[13px] text-[#c9d2ea] hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#8798ff]">
  <span className={`rounded-md px-1.5 py-0.5 text-[10.5px] font-bold uppercase tracking-[0.06em] ${chain==='Zcash'?'bg-[#f4b728]/12 text-[#f6cd6a]':'bg-[#8798ff]/14 text-[#c4cbff]'}`}>{chain}</span>
  <span className="underline-offset-4 group-hover:underline">{label}</span>
  <ExternalLink size={11} className="shrink-0 text-[#8f9ab4]"/>
  <span className="sr-only">(opens an explorer)</span>
 </a>;
}
