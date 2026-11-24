/** Authenticated loopback signing for one unlocked enrollment. Never accepts or returns keys.
 * A peer may pin a public job: nothing signs until its own admission has checked the chains. */
import {createServer,type IncomingMessage,type ServerResponse} from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import type {LocalIdentity} from '../custody/companion-vault';
import {enrolledRole,checkEnrollmentAgreement,type Role} from '../custody/enrollment';
import {join} from 'node:path';
import {privateRead} from '../custody/companion-vault';
import {assertJournalReady} from '../custody/loan-journal';
import {assertLocalConsent} from '../custody/local-consent';
import {rpcOutage,VerificationUnavailable,type ChainTrust} from '../verification/chain-verification';
import {enrolledRound,importEnrolledLiveJob,checkEnrolledJob} from '../signing/enrolled-signing';
import {checkPeerNote} from '../signing/role-admission';
import {claimSteps,lenderClaimStep,type ClaimStep} from '../signing/lender-claim';
import type {RoundRequest} from '../signing/native-role';
function reply(res:ServerResponse,status:number,value:unknown){res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));}
function authorized(req:IncomingMessage,token:string){const a=Buffer.from(req.headers.authorization??''),b=Buffer.from(`Bearer ${token}`);return a.length===b.length&&timingSafeEqual(a,b);}
export function parseEnrolledRequest(input:unknown,role:Role,purpose:'custody'|'escrow'='custody'):RoundRequest{
 if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('Signing request required');
 const r=input as Record<string,unknown>,action=String(r.action);
 if(!['commit','package','share','finish','transparent'].includes(action)||typeof r.job!=='string'||!/^[a-f0-9]{32}$/.test(r.job)||r.partner!=='cosigner')throw new Error('Invalid enrolled signing request');
 const allowed=['action','job','partner',...({package:['commitments'],share:['package'],finish:['package','shares','authorization']}[action]??[])];
 // The lender's transparent authorization is the only request with another partner.
 if(Object.keys(r).some(k=>!allowed.includes(k)))throw new Error('Unexpected signing field');
 const hex=(v:unknown,max=150_000)=>typeof v==='string'&&v.length>0&&v.length<=max&&v.length%2===0&&/^[a-f0-9]+$/.test(v);
 const map=(v:unknown)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.entries(v).length===2&&Object.entries(v).every(([k,b])=>hex(k,128)&&hex(b));
 if(['share','finish'].includes(action)&&!hex(r.package)||action==='package'&&!map(r.commitments)||action==='finish'&&!map(r.shares)||r.authorization!==undefined&&!hex(r.authorization))throw new Error('Invalid signing payload');
 // Escrow has two primaries; native and admission tie each to its own outcome.
 if(['package','finish'].includes(action)&&!(purpose==='escrow'?['lender','client']:['client']).includes(role)||action==='transparent')throw new Error('Wrong enrolled signing role');
 return r as RoundRequest;
}
export async function enrolledRoleServer(o:{home:string;binary:string;identity:LocalIdentity;token:string;rpc?:string;requiredChainTrust?:ChainTrust}){
 if(!/^[a-f0-9]{64}$/.test(o.token))throw new Error('A dedicated 256-bit service token is required');
 await checkEnrollmentAgreement(o.home,o.identity);const own=await enrolledRole(o.home,o.identity);let busy=false;const controller=new AbortController();
 const server=createServer(async(req,res)=>{
  if(!/^127\.0\.0\.1:\d+$/.test(req.headers.host??'')||req.headers.origin||!authorized(req,o.token))return reply(res,403,{error:'Enrolled role access denied'});
  if(req.method==='GET'&&req.url==='/health')return reply(res,200,{role:own.role,mode:'sealed-enrollment',session:own.enrollment.loan,publicDepositsEnabled:false,independentOperators:false});
  if(req.method==='GET'&&/^\/ready\/[a-f0-9]{32}$/.test(req.url??'')){
   try{if(busy)throw new Error();await assertJournalReady(o.home,o.identity);const id=req.url!.split('/')[2],job=JSON.parse((await privateRead(join(o.home,'signing/jobs',id+'.json'),200000)).toString());if(own.role==='client')await assertLocalConsent(join(o.home,'signing'),id);return reply(res,200,{job:job.id,digest:job.digest,role:own.role,session:own.enrollment.loan,ready:true});}catch{return reply(res,409,{ready:false});}
  }
  const claim=req.url?.startsWith('/claim/')?req.url.slice(7) as ClaimStep:null;
  if(req.method!=='POST'||!(req.url==='/round'||(req.url==='/import'||req.url==='/check'||req.url==='/note-check')&&own.enrollment.purpose==='custody'&&own.role!=='client'||claim&&claimSteps.includes(claim)&&own.enrollment.purpose==='escrow'&&(claim==='claim-import'?own.role==='cosigner':own.role!=='cosigner')))return reply(res,404,{error:'Unknown enrolled operation'});
  if(req.headers['content-type']!=='application/json')return reply(res,415,{error:'JSON required'});
  // A check writes nothing, so it never holds up a signing request.
  const checking=req.url==='/check'||req.url==='/note-check';if(busy&&!checking)return reply(res,409,{error:'Signing operation already in progress'});if(!checking)busy=true;
  try{
   if(o.requiredChainTrust){const pin=JSON.parse((await privateRead(join(o.home,'live-mode.json'))).toString());if(pin.chainTrust!==o.requiredChainTrust)throw new Error('Participant trust policy changed');}
   let bytes='';for await(const b of req){bytes+=b;if(Buffer.byteLength(bytes)>200_000)throw new Error('Oversized signing request');}
   const input:unknown=JSON.parse(bytes);let request:RoundRequest;
   if(claim){const q=input as Parameters<typeof lenderClaimStep>[5];if(!q||typeof q!=='object'||Object.keys(q).some(k=>!['transitionTxid','binding','evidenceHeight','bundle'].includes(k)))throw new Error('Unexpected claim field');return reply(res,200,await lenderClaimStep(join(o.home,'../../..'),o.binary,o.identity,own.enrollment.loan,claim,q));}
   if(req.url==='/import'){const q=input as {job:Record<string,unknown>;policy:Record<string,unknown>};if(!q||typeof q!=='object'||Object.keys(q).sort().join(',')!=='job,policy')throw new Error('Unexpected import field');return reply(res,200,await importEnrolledLiveJob(o.home,o.identity,q));}
   if(req.url==='/check'){const q=input as {job?:unknown};if(!q||typeof q!=='object'||Object.keys(q).join()!=='job'||typeof q.job!=='string'||!/^[a-f0-9]{32}$/.test(q.job))throw new Error('Unexpected check field');return reply(res,200,await checkEnrolledJob(o.home,o.binary,o.identity,q.job,o.rpc));}
   // Public block data only: it decides nothing, and the signer repeats its own limits at signing.
   if(req.url==='/note-check'){const q=input as {nullifier?:unknown;birthday?:unknown;toHeight?:unknown;toHash?:unknown},hash=/^[a-f0-9]{64}$/;if(!q||typeof q!=='object'||Object.keys(q).sort().join()!=='birthday,nullifier,toHash,toHeight'||typeof q.nullifier!=='string'||!hash.test(q.nullifier)||typeof q.toHash!=='string'||!hash.test(q.toHash)||!Number.isSafeInteger(q.birthday)||!Number.isSafeInteger(q.toHeight))throw new Error('Unexpected note check field');await checkPeerNote(join(o.home,'signing'),{binary:o.binary,birthday:q.birthday as number,toHeight:q.toHeight as number,toHash:q.toHash,nullifier:q.nullifier},AbortSignal.timeout(90_000),5_000);return reply(res,200,{checked:true});}
   // This participant alone owns the transparent timelock input. Native admission
   // still verifies its outpoint, policy and digest before deriving a signature.
   if(own.role==='lender'&&input&&typeof input==='object'&&!Array.isArray(input)&&JSON.stringify(Object.keys(input).sort())===JSON.stringify(['action','job','partner'])&&(input as RoundRequest).action==='transparent'&&(input as RoundRequest).partner==='lender'&&/^[a-f0-9]{32}$/.test((input as RoundRequest).job))request=input as RoundRequest;
   else request=parseEnrolledRequest(input,own.role,own.enrollment.purpose);
   const result=await enrolledRound(o.home,o.binary,o.identity,request,o.rpc,controller.signal);
   return reply(res,200,result);
  }catch(e){if(e instanceof VerificationUnavailable||rpcOutage(e))return reply(res,503,{error:'Zcash verification temporarily unavailable. Retry the same saved loan later.',stage:'verification-unavailable'});console.error(`Rejected ${req.url}: ${(e as Error).message}`);
   // A slow witness says nothing about the loan, so the client retries the same request.
   if((e as Error).name==='TimeoutError')return reply(res,503,{error:'Zcash verification temporarily unavailable. Retry the same saved loan later.',stage:'verification-unavailable'});
   return reply(res,422,{error:'Enrolled signing rejected. Preserve the journal and review local approval.',stage:'admission'});}finally{if(!checking)busy=false;}
 });server.once('close',()=>controller.abort());return server;
}
