"use client";
import {useCallback,useEffect,useRef,useState} from 'react';
import {parseCompanionSession,type CompanionSession} from '@sicara/model/companion';
import {parseUserOnboarding,type UserOnboarding} from '@sicara/model/onboarding';
const endpoint='http://127.0.0.1:43119';
export function useCompanion(open:boolean){
 const token=useRef<string|null>(null),active=useRef(false);
 const[session,setSession]=useState<CompanionSession|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const[onboarding,setOnboarding]=useState<UserOnboarding|null>(null);
 const verify=useCallback(async(signal?:AbortSignal)=>{
  if(!['127.0.0.1','localhost'].includes(location.hostname)||!token.current)throw new Error('Local pairing required');
  const credential=token.current;
  const r=await fetch(`${endpoint}/session`,{headers:{Authorization:`Bearer ${credential}`},cache:'no-store',signal:signal??AbortSignal.timeout(5000)});
  if(!r.ok)throw new Error('Session unavailable');const next=parseCompanionSession(await r.json());
  const setup=await fetch(`${endpoint}/onboarding`,{headers:{Authorization:`Bearer ${credential}`},cache:'no-store',signal:signal??AbortSignal.timeout(5000)});
  if(!setup.ok)throw new Error('Wallet setup unavailable');const value=await setup.json();
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!==(value.available===true?'available,status':'available')||typeof value.available!=='boolean')throw new Error('Invalid wallet setup');
  const status=value.available?parseUserOnboarding(value.status):null;
  if(signal?.aborted||token.current!==credential)return;
  setOnboarding(status);setSession(next);setError('');
 },[]);
 async function pair(code:string){
  if(active.current)return;active.current=true;setBusy(true);setError('');
  try{
   if(!['127.0.0.1','localhost'].includes(location.hostname))throw new Error();
   const r=await fetch(`${endpoint}/pair`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:code.trim()}),signal:AbortSignal.timeout(5000)});
   if(!r.ok)throw new Error();const v=await r.json();
   if(Object.keys(v).sort().join(',')!=='expiresAt,token'||typeof v.token!=='string'||!/^[a-f0-9]{64}$/.test(v.token)||!Number.isSafeInteger(v.expiresAt)||v.expiresAt<=Date.now()||v.expiresAt>Date.now()+1_800_000)throw new Error();
   token.current=v.token;await verify();
  }catch{token.current=null;setSession(null);setOnboarding(null);setError('Could not pair or verify this wallet setup. Check the companion terminal. An expired or already-used code requires restarting the companion.');}finally{active.current=false;setBusy(false);}
 }
 async function refresh(){if(active.current)return;active.current=true;setBusy(true);try{await verify();}catch{setSession(null);setOnboarding(null);setError('Connection or wallet setup unavailable. Check your local terminal before pairing again.');}finally{active.current=false;setBusy(false);}}
 async function disconnect(){if(active.current)return;active.current=true;setBusy(true);const credential=token.current;token.current=null;setSession(null);setOnboarding(null);setError('');try{if(credential)await fetch(`${endpoint}/disconnect`,{method:'POST',headers:{Authorization:`Bearer ${credential}`},signal:AbortSignal.timeout(5000)});}catch{/* Local credential is discarded even if the companion is offline. */}finally{active.current=false;setBusy(false);}}
 useEffect(()=>{
  if(!open||!session)return;const controller=new AbortController();let timer:ReturnType<typeof setTimeout>;
  const poll=async()=>{try{await verify(AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]));}catch{if(!controller.signal.aborted){setSession(null);setOnboarding(null);setError('Companion or wallet setup unavailable. Check the local terminal before continuing.');}}if(!controller.signal.aborted)timer=setTimeout(poll,15_000);};
  timer=setTimeout(poll,15_000);return()=>{controller.abort();clearTimeout(timer);};
 },[open,session,verify]);
 return{session,onboarding,busy,error,pair,refresh,disconnect};
}
