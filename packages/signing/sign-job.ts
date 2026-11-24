/** Coordinator carries public commitments, never a peer's private share. */
import {nativeRole,type RoundRequest} from './native-role';
import {VerificationUnavailable} from '../verification/chain-verification';
import {admitRole} from './role-admission';
import type {ClaimOperations} from './lender-claim';
type Peer={url:string;token:string};
export type SignJobOptions={home:string;binary:string;job:string;mode:'testnet-default'|'testnet-paid-return'|'testnet-escrow-paid'|'testnet-escrow-unpaid';rpc:string;cosigner:Peer;lender:Peer};
async function remote(peer:Peer,request:RoundRequest,signal:AbortSignal){
 const u=new URL(peer.url);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.pathname!=='/'||u.username||u.password||u.search||u.hash)throw new Error('Unpinned signing peer');
 const r=await fetch(new URL('/round',u),{method:'POST',headers:{Authorization:`Bearer ${peer.token}`,'Content-Type':'application/json'},body:JSON.stringify(request),signal:AbortSignal.any([signal,AbortSignal.timeout(120_000)]),redirect:'error'});
 const bytes=await r.text();if(bytes.length>200_000)throw new Error('Oversized signing result');
 if(!r.ok){if(r.status===503){try{if(JSON.parse(bytes).stage==='verification-unavailable')throw new VerificationUnavailable();}catch(e){if(e instanceof VerificationUnavailable)throw e;}}let stage='unavailable';try{const v=JSON.parse(bytes);if(['request','admission','native-round'].includes(v.stage))stage=v.stage;}catch{/* No untrusted response detail is exposed. */}throw new Error(`Role rejected signing (${r.status}, ${stage})`);}
 return JSON.parse(bytes) as Record<string,unknown>;
}
export async function signJob(o:SignJobOptions,signal:AbortSignal){
 const job=o.job,partner='cosigner' as const;
 const local=async(r:RoundRequest)=>nativeRole(o.binary,o.home,{...r,partner,admission:await admitRole(o.home,job,o.binary,o.rpc,partner)},signal);
 const client=await local({action:'commit',job}),co=await remote(o.cosigner,{action:'commit',job,partner},signal);
 if(typeof client.signer!=='string'||typeof co.signer!=='string'||client.signer===co.signer||typeof client.commitment!=='string'||typeof co.commitment!=='string')throw new Error('Unexpected signing parties');
 const pack=await local({action:'package',job,commitments:{[client.signer]:client.commitment,[co.signer]:co.commitment}});
 if(typeof pack.package!=='string')throw new Error('Missing signing package');
 const a=await local({action:'share',job,package:pack.package}),b=await remote(o.cosigner,{action:'share',job,partner,package:pack.package},signal);
 if(typeof a.share!=='string'||typeof b.share!=='string')throw new Error('Missing signing shares');
 let authorization:string|undefined;
 if(o.mode==='testnet-default'){
  const lender=await remote(o.lender,{action:'transparent',job,partner:'lender'},signal);
  if(typeof lender.authorization!=='string')throw new Error('Missing timelock authorization');authorization=lender.authorization;
 }
 const result=await local({action:'finish',job,package:pack.package,shares:{[client.signer]:a.share,[co.signer]:b.share},...(authorization?{authorization}:{})});
 if(result.scope!==o.mode||result.transactionVerified!==true||result.broadcastEnabled!==false||typeof result.txid!=='string'||!/^[a-f0-9]{64}$/.test(result.txid))throw new Error('Unverified signed transaction');
 return {txid:result.txid,job,transactionVerified:true,broadcastEnabled:false};
}

/** An escrow exit over each participant's own authenticated service. */
export function claimOperations(primary:Peer,cosigner:Peer,mode:'testnet-escrow-unpaid'|'testnet-escrow-paid'='testnet-escrow-unpaid'):ClaimOperations{
 const post=async(peer:Peer,step:string,body:unknown)=>{
  const u=new URL(peer.url);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.pathname!=='/'||u.username||u.password||u.search||u.hash)throw new Error('Unpinned signing peer');
  const r=await fetch(new URL(`/claim/${step}`,u),{method:'POST',headers:{Authorization:`Bearer ${peer.token}`,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(150_000),redirect:'error'});
  if(r.status===503)throw new VerificationUnavailable();if(!r.ok)throw new Error('Escrow step rejected');return r.json();
 };
 return {
  scan:transitionTxid=>post(primary,'claim-scan',{transitionTxid}),
  build:input=>post(primary,'claim-build',input),
  importPeer:bundle=>post(cosigner,'claim-import',{bundle}).then(()=>undefined),
  sign:(job,signal)=>signEscrowJob({job,mode,primary,cosigner},signal),
  send:transitionTxid=>post(primary,'claim-send',{transitionTxid}),
  confirm:transitionTxid=>post(primary,'claim-confirm',{transitionTxid}),
 };
}

/** Both recovery signers run behind their own HTTP service; no role path or key
 * is available to this coordinator. The primary is borrower (paid) or lender. */
export async function signEscrowJob(o:{job:string;mode:'testnet-escrow-paid'|'testnet-escrow-unpaid';primary:Peer;cosigner:Peer;onStage?:(stage:string)=>void},signal:AbortSignal){
 const job=o.job,partner='cosigner' as const;
 o.onStage?.('primary-commit');const a=await remote(o.primary,{action:'commit',job,partner},signal);
 o.onStage?.('cosigner-commit');const b=await remote(o.cosigner,{action:'commit',job,partner},signal);
 if(typeof a.signer!=='string'||typeof b.signer!=='string'||a.signer===b.signer||typeof a.commitment!=='string'||typeof b.commitment!=='string')throw new Error('Wrong recovery signers');
 o.onStage?.('primary-package');const p=await remote(o.primary,{action:'package',job,partner,commitments:{[a.signer]:a.commitment,[b.signer]:b.commitment}},signal);if(typeof p.package!=='string')throw new Error('Missing recovery package');
 o.onStage?.('primary-share');const left=await remote(o.primary,{action:'share',job,partner,package:p.package},signal);
 o.onStage?.('cosigner-share');const right=await remote(o.cosigner,{action:'share',job,partner,package:p.package},signal);
 if(typeof left.share!=='string'||typeof right.share!=='string')throw new Error('Missing recovery shares');
 o.onStage?.('primary-finish');const result=await remote(o.primary,{action:'finish',job,partner,package:p.package,shares:{[a.signer]:left.share,[b.signer]:right.share}},signal);
 if(result.scope!==o.mode||result.transactionVerified!==true||result.broadcastEnabled!==false||typeof result.txid!=='string'||!/^[a-f0-9]{64}$/.test(result.txid))throw new Error('Unverified recovery transaction');
 return {job,txid:result.txid,mode:o.mode,transactionVerified:true,broadcastEnabled:false};
}

/** Fresh-user coordinator: every share stays behind that participant's service. */
export async function signEnrolledJob(o:{job:string;mode:'testnet-default'|'testnet-paid-return';client:Peer;cosigner:Peer;lender:Peer},signal:AbortSignal){
 const call=(r:RoundRequest)=>remote(o.client,r,signal),job=o.job,partner='cosigner' as const;
 const a=await call({action:'commit',job,partner}),b=await remote(o.cosigner,{action:'commit',job,partner},signal);
 if(typeof a.signer!=='string'||typeof b.signer!=='string'||a.signer===b.signer||typeof a.commitment!=='string'||typeof b.commitment!=='string')throw new Error('Wrong enrolled participants');
 const p=await call({action:'package',job,partner,commitments:{[a.signer]:a.commitment,[b.signer]:b.commitment}});if(typeof p.package!=='string')throw new Error('Missing enrolled signing package');
 const left=await call({action:'share',job,partner,package:p.package}),right=await remote(o.cosigner,{action:'share',job,partner,package:p.package},signal);
 if(typeof left.share!=='string'||typeof right.share!=='string')throw new Error('Missing enrolled signing shares');
 let authorization:string|undefined;if(o.mode==='testnet-default'){const lender=await remote(o.lender,{action:'transparent',job,partner:'lender'},signal);if(typeof lender.authorization!=='string')throw new Error('Missing enrolled timelock signature');authorization=lender.authorization;}
 const result=await call({action:'finish',job,partner,package:p.package,shares:{[a.signer]:left.share,[b.signer]:right.share},...(authorization?{authorization}:{})});
 if(result.scope!==o.mode||result.transactionVerified!==true||result.broadcastEnabled!==false||typeof result.txid!=='string'||!/^[a-f0-9]{64}$/.test(result.txid))throw new Error('Unverified enrolled transaction');
 return {job,txid:result.txid,transactionVerified:true,broadcastEnabled:false};
}
