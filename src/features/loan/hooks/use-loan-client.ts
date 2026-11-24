"use client";
import {useCallback,useEffect,useRef,useState} from 'react';
import {parseClientStatus,type ClientStatus} from '@sicara/model/status';
import type {FreshAction} from '@sicara/model/fresh-journey';
import type {WalletRole,WalletStage} from '@sicara/model/wallet-loan';

const endpoint='http://127.0.0.1:43120';
/** The browser can reach the borrower's own client only when the app itself is served from this machine. */
export const isLocalApp=()=>typeof location!=='undefined'&&['127.0.0.1','localhost'].includes(location.hostname);

/** Talks to the loan service the borrower runs on this computer. It never holds keys: it shows
 * the client's own state and forwards one request at a time, which the client checks itself. */
export function useLoanClient(){
 const [status,setStatus]=useState<ClientStatus|null>(null),[connecting,setConnecting]=useState(true),[sending,setSending]=useState(false),[error,setError]=useState('');
 const [local,setLocal]=useState<boolean|null>(null);
 const latest=useRef<ClientStatus|null>(null);
 const read=useCallback(async(signal?:AbortSignal)=>{
  const r=await fetch(`${endpoint}/status`,{cache:'no-store',signal:signal??AbortSignal.timeout(5000)});
  if(!r.ok)throw new Error('rejected');
  const value=parseClientStatus(await r.json());latest.current=value;setStatus(value);return value;
 },[]);
 // Polls quickly while connected and slowly while not, so starting the client is picked up by itself.
 useEffect(()=>{
  const here=isLocalApp();const first=setTimeout(()=>{setLocal(here);if(!here)setConnecting(false);},0);if(!here)return()=>clearTimeout(first);
  const controller=new AbortController();let timer:ReturnType<typeof setTimeout>;
  const poll=async()=>{
   try{await read(AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]));setError('');}
   catch{if(controller.signal.aborted)return;if(latest.current)setError('Lost the connection to your client. Its saved progress is safe; this page reconnects by itself.');latest.current=null;setStatus(null);}
   finally{if(!controller.signal.aborted){setConnecting(false);timer=setTimeout(poll,latest.current?2500:6000);}}
  };
  void poll();return()=>{clearTimeout(first);controller.abort();clearTimeout(timer);};
 },[read]);
 const post=async(path:string,body:Record<string,string>,timeout=5000)=>{
  const r=await fetch(`${endpoint}${path}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(timeout)});
  if(r.status===409)throw new Error('Your client is still working on the last step. Wait a moment, then try again.');
  if(!r.ok)throw new Error('Your client didn’t accept this step. Check its terminal, then try again.');
  await read();
 };
 const act=async(action:FreshAction)=>{
  const session=latest.current?.journey?.session;if(!session||sending)return;setSending(true);setError('');
  try{await post('/journey/action',{action,session,confirmation:'ISOLATED_TESTNET_LOAN'});}catch(e){setError(e instanceof Error?e.message:'This step didn’t start.');}finally{setSending(false);}
 };
 const walletCall=async(path:string,body:Record<string,string>)=>{const session=latest.current?.journey?.session;if(!session)throw new Error('Reconnect your client first.');await post(`/journey/wallet/${path}`,{session,...body},path==='bind'?20_000:5000);};
 return {status,local,connecting,sending,error,act,
  // Read-only checks run quietly; a failure here only means the next poll tries again.
  check:async(action:FreshAction)=>{const session=latest.current?.journey?.session;if(!session||latest.current?.check.state==='running')return;try{await post('/journey/action',{action,session,confirmation:'ISOLATED_TESTNET_LOAN'});}catch{/* Retried on the next interval. */}},
  bindWallet:(address:string,signature:string,role:WalletRole)=>walletCall('bind',{address,signature,role}),
  attestWallet:()=>walletCall('attest',{}),
  reportWalletTx:(stage:WalletStage,hash:string)=>walletCall('report',{stage,hash})};
}
export type LoanClient=ReturnType<typeof useLoanClient>;
