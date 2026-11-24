"use client";
import {useState} from 'react';
import {focusRing,primaryButton} from '@/components/ui/control-styles';
import type {useCompanion} from '../hooks/use-companion';
import {WalletOnboarding} from './wallet-onboarding';
export function CompanionSetup({companion}:{companion:ReturnType<typeof useCompanion>}){
 const[code,setCode]=useState('');
 return <section aria-labelledby="companion-title" className="py-2">
  <div className="flex items-center justify-between gap-3"><h3 id="companion-title" className="text-sm font-semibold">{companion.session?'Companion connected':'Connect your companion'}</h3>{companion.session&&<span className="size-2 rounded-full bg-emerald-300" aria-label="Connected"/>}</div>
  {!companion.session?<>
   <p className="mt-2 text-xs leading-5 text-[#9ba8c0]">Enter the code shown in your companion terminal.</p>
   <form className="mt-5 space-y-3" onSubmit={e=>{e.preventDefault();void companion.pair(code).then(()=>setCode(''));}}>
    <label htmlFor="companion-code" className="block text-xs text-[#bdc9e0]">Pairing code</label>
    <input id="companion-code" value={code} onChange={e=>setCode(e.target.value.replace(/[^a-fA-F0-9]/g,'').slice(0,16))} autoComplete="off" spellCheck={false} maxLength={16} placeholder="16-character code" aria-describedby="companion-code-hint" className={`min-h-12 w-full rounded-xl border border-white/10 bg-black/15 px-4 font-mono text-sm uppercase tracking-wider text-[#edf0f5] placeholder:normal-case placeholder:tracking-normal placeholder:text-[#68738b] ${focusRing}`}/>
    <p id="companion-code-hint" className="text-[11px] text-[#8794ad]">Never enter your password or wallet seed here.</p>
    <button disabled={companion.busy||code.length!==16} className={`${primaryButton} min-h-11 text-xs`}>{companion.busy?'Connecting…':'Connect companion'}</button>
   </form>
   <details className="mt-5 border-t border-white/8 pt-3 text-xs text-[#9ba8c0]"><summary className={`cursor-pointer py-2 ${focusRing}`}>First time? Set up your wallet</summary><p className="mt-2 leading-5">Run these in Sicara’s folder. Choose your password only in the terminal and save the encrypted backup separately.</p><code className="mt-3 block break-all text-[11px] leading-6 text-[#c7d1ea]">pnpm private:companion setup my-wallet<br/>pnpm private:companion backup /absolute/separate/location/root.vault my-wallet<br/>pnpm private:companion connect http://127.0.0.1:3000 my-wallet</code><p className="mt-3 leading-5">If your profile already exists, use connect. Keep its existing keys and backup. Pairing codes expire after five minutes.</p></details>
  </>:<>
   <p role="status" className="mt-2 text-xs leading-5 text-[#9ba8c0]">{companion.onboarding?'Your wallet setup is checked on this computer.':'Status connection only. Unlock your own profile to check wallet setup.'}</p>
   {companion.onboarding?<WalletOnboarding status={companion.onboarding}/>:<details className="mt-5 text-xs text-[#9ba8c0]"><summary className={`cursor-pointer py-2 ${focusRing}`}>Connect your own wallet</summary><p className="mt-2 leading-5">{companion.session.keys==='recovery-only'?'This restored profile needs its current loan and signing records reconciled before use.':'Stop the status companion, then use connect with your existing profile. Create and verify an encrypted backup first if needed.'}</p><code className="mt-3 block break-all text-[11px] leading-5 text-[#c7d1ea]">pnpm private:companion connect http://127.0.0.1:3000 my-wallet</code><p className="mt-2 leading-5">Replace my-wallet with your existing profile name. A root backup does not include loan shares or signing journals.</p></details>}
   <div className="mt-5 flex items-center justify-between border-t border-white/8 pt-3"><button disabled={companion.busy} type="button" onClick={()=>void companion.refresh()} className={`min-h-10 rounded-lg px-1 text-xs font-semibold text-[#c7d1ea] disabled:opacity-40 ${focusRing}`}>{companion.busy?'Checking…':'Refresh setup'}</button><button disabled={companion.busy} type="button" onClick={()=>void companion.disconnect()} className={`min-h-10 rounded-lg px-1 text-xs text-[#929fba] disabled:opacity-40 ${focusRing}`}>Disconnect</button></div>
  </>}
  {companion.error&&<p role="alert" className="mt-4 text-xs leading-5 text-amber-200">{companion.error}</p>}
 </section>;
}
