"use client";
import {useState} from 'react';
import {Check,Copy} from '@/components/ui/icons';
import {focusRing} from '@/components/ui/control-styles';

/** A command or id the person copies elsewhere. Monospace, wraps, one click to copy. */
export function CopyText({text,label,small=false}:{text:string;label:string;small?:boolean}){
 const [copied,setCopied]=useState(false);
 const copy=async()=>{try{await navigator.clipboard.writeText(text);setCopied(true);setTimeout(()=>setCopied(false),1600);}catch{/* Selecting the text still works. */}};
 return <div className="flex items-start gap-2 rounded-xl border border-white/[0.08] bg-black/30 py-2 pl-3 pr-1.5">
  <code className={`min-w-0 flex-1 py-1 [overflow-wrap:anywhere] font-mono leading-5 text-[#c9d2ea] ${small?'text-[11px]':'text-[12.5px]'}`}>{text}</code>
  <button type="button" onClick={()=>void copy()} aria-label={copied?`${label} copied`:`Copy ${label}`} className={`inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-[#9aa6c4] transition-colors hover:bg-white/10 hover:text-white ${focusRing}`}>{copied?<Check size={15} className="text-emerald-300"/>:<Copy size={15}/>}</button>
 </div>;
}
