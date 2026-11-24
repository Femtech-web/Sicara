/** Client-owned adapter. Peer private directories are never opened by the runner. */
import {join,resolve} from 'node:path';
import {lstat,realpath,symlink} from 'node:fs/promises';
import {privateRead,privateSave,privateDirectory,type LocalIdentity} from '../custody/companion-vault';
import {assertEnrolledAlias} from '../signing/enrolled-live-session';
import {journalOperation,assertJournalReady} from '../custody/loan-journal';
import {enrolledNativeStep,prepareEnrolledLiveJob} from '../signing/enrolled-live-job';
import {importEnrolledLiveJob} from '../signing/enrolled-signing';
import {LocalApprovalRequired,requireEnrolledSigningApproval} from '../signing/enrolled-approval';
import {signEnrolledJob} from '../signing/sign-job';
import {VerificationUnavailable} from '../verification/chain-verification';
export type EnrolledPeer={url:string;token:string};
async function call(peer:EnrolledPeer,path:string){const u=new URL(peer.url);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.pathname!=='/'||u.username||u.password||u.hash||u.search)throw new Error('Unpinned enrolled service');const r=await fetch(new URL(path,u),{headers:{Authorization:`Bearer ${peer.token}`},signal:AbortSignal.timeout(3000),redirect:'error'});if(!r.ok)throw new Error('Enrolled service not ready');return r.json() as Promise<Record<string,unknown>>;}
async function pinned(path:string,value:unknown){const bytes=Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value));try{await privateSave(path,bytes);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||!(await privateRead(path,2_000_000)).equals(bytes))throw e;}}
async function importAtPeer(peer:EnrolledPeer,bundle:unknown){const u=new URL(peer.url);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.pathname!=='/')throw new Error('Unpinned enrolled service');const r=await fetch(new URL('/import',u),{method:'POST',headers:{Authorization:`Bearer ${peer.token}`,'Content-Type':'application/json'},body:JSON.stringify(bundle),signal:AbortSignal.timeout(30_000),redirect:'error'});if(r.status===409||r.status===503)throw new VerificationUnavailable();if(!r.ok)throw new Error('Peer refused the signing job');}
async function checkAtPeer(peer:EnrolledPeer,job:string,signal:AbortSignal){const u=new URL(peer.url);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.pathname!=='/')throw new Error('Unpinned enrolled service');let r:Response;try{r=await fetch(new URL('/check',u),{method:'POST',headers:{Authorization:`Bearer ${peer.token}`,'Content-Type':'application/json'},body:JSON.stringify({job}),signal:AbortSignal.any([signal,AbortSignal.timeout(120_000)]),redirect:'error'});}catch(e){if(signal.aborted)throw e;throw new VerificationUnavailable();}
 // A busy signer is still working through an earlier request for this check.
 if(r.status===503||r.status===409)throw new VerificationUnavailable();if(!r.ok)throw new Error('Signer rejected this loan');}
export type PeerNoteCheck={nullifier:string;birthday:number;toHeight:number;toHash:string};
async function noteCheckedAtPeer(peer:EnrolledPeer,q:PeerNoteCheck,signal:AbortSignal){const u=new URL(peer.url);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.pathname!=='/')throw new Error('Unpinned enrolled service');let r:Response;try{r=await fetch(new URL('/note-check',u),{method:'POST',headers:{Authorization:`Bearer ${peer.token}`,'Content-Type':'application/json'},body:JSON.stringify(q),signal:AbortSignal.any([signal,AbortSignal.timeout(120_000)]),redirect:'error'});}catch(e){if(signal.aborted)throw e;return false;}
 if(r.status===503||r.status===409)return false;if(!r.ok)throw new Error('Signer rejected this loan');return true;}
export async function enrolledBackend(o:{root:string;home:string;identity:LocalIdentity;name:string;minimumZats?:number;importAtPeers?:boolean;client:EnrolledPeer;cosigner:EnrolledPeer;lender:EnrolledPeer}){
 if(!/^[a-z0-9-]{1,48}$/.test(o.name))throw new Error('Invalid journey name');await assertJournalReady(o.home,o.identity);const {session,directory}=await assertEnrolledAlias(o.root,o.home,o.identity),exchange=join(o.root,'.local/loan-journeys',o.name,'exchange');
 const publicFunding=JSON.parse((await privateRead(join(directory,'public/funding.json'))).toString());
 const health=async()=>{const values=await Promise.all((['cosigner','lender'] as const).map(async role=>{try{const v=await call(o[role],'/health');return v.role===role&&v.mode==='sealed-enrollment'&&v.session===session?'online' as const:'offline' as const;}catch{return 'offline' as const;}}));return {cosigner:values[0],lender:values[1]};};
 return {session,fundingAddress:publicFunding.address as string,health,
  native:(action:string,sending:boolean,extra:Record<string,string>,signal?:AbortSignal)=>enrolledNativeStep(o.root,o.home,o.identity,action,sending,extra,signal),
  async fundingReady(signal:AbortSignal){const result=await enrolledNativeStep(o.root,o.home,o.identity,'scan',false,{scenario:'funding'},signal);if(result.state==='awaiting-confirmations')return false;const s=JSON.parse((await privateRead(join(directory,'client/funding-scan.json'),2_000_000)).toString());const notes=(s.notes as {spent:boolean;value:string}[]).filter(n=>n.spent===false);if(notes.length<1||notes.length>3)return false;const total=notes.reduce((n,v)=>n+BigInt(v.value),0n);const collateral=BigInt((o.minimumZats??100_000)+100_000);return total>=collateral+BigInt(notes.length===3?31000:26000)&&total<=100000000n;},
  async evm(step:string,operation:()=>Promise<void>){const result=await journalOperation(o.home,o.identity,{action:'enrolled-evm-step',step},async()=>{try{await operation();return {completed:true};}catch{return {completed:false};}});if(!result.completed)throw new Error('EVM step stopped; inspect its saved receipt before retrying');},
  // Waits rather than fails: a long catch-up or a dropped tunnel only delays the loan here.
  async checkNoteAtPeers(q:PeerNoteCheck,signal:AbortSignal){
   if(!o.importAtPeers)return;
   while(!(await Promise.all((['cosigner','lender'] as const).map(role=>noteCheckedAtPeer(o[role],q,signal)))).every(Boolean)){if(signal.aborted)throw new VerificationUnavailable();await new Promise<void>(done=>{const t=setTimeout(done,15_000);signal.addEventListener('abort',()=>{clearTimeout(t);done();},{once:true});});}
  },
  // The borrower reviews its escrow refund like any other transaction it signs.
  async refundApproval(bundle:{job:Record<string,unknown>}){await privateDirectory(exchange);await pinned(join(exchange,'refund.json'),bundle);await requireEnrolledSigningApproval(join(o.home,'../escrow'),String(bundle.job.id),'refund');},
  async roleSign(purpose:'default'|'return',signal:AbortSignal){
   const bundle=await prepareEnrolledLiveJob(o.root,o.home,o.identity,purpose),job=String(bundle.peer.job.id);
   await importEnrolledLiveJob(o.home,o.identity,bundle.client);await privateDirectory(exchange);await pinned(join(exchange,purpose+'.json'),bundle.peer);
   if(o.importAtPeers)for(const role of (purpose==='default'?['cosigner','lender']:['cosigner']) as ('cosigner'|'lender')[])await importAtPeer(o[role],bundle.peer);
   // Ask for the borrower's approval only once the other signers accept, so a slow check cannot use it up.
   if(o.importAtPeers&&purpose==='default')await Promise.all((['cosigner','lender'] as const).map(role=>checkAtPeer(o[role],job,signal)));
   await requireEnrolledSigningApproval(o.home,job,purpose);
   for(const role of (purpose==='default'?['client','cosigner','lender']:['client','cosigner']) as ('client'|'cosigner'|'lender')[]){try{const ready=await call(o[role],'/ready/'+job);if(ready.ready!==true||ready.job!==job||ready.digest!==bundle.peer.job.digest||ready.session!==session||ready.role!==role)throw new Error();}catch{throw new LocalApprovalRequired(purpose,job);}}
   const signed=await signEnrolledJob({job,mode:purpose==='default'?'testnet-default':'testnet-paid-return',client:o.client,cosigner:o.cosigner,lender:o.lender},signal);
   await journalOperation(o.home,o.identity,{action:'export-enrolled-signed-transaction',purpose,job,txid:signed.txid},async()=>{
    const target=join(o.home,'service-export'),alias=join(o.root,'.local/private-loans',o.name);await privateDirectory(join(target,'client/jobs'));await privateDirectory(join(o.root,'.local/private-loans'));
    try{const stat=await lstat(alias);if(!stat.isSymbolicLink()||await realpath(alias)!==resolve(target))throw new Error('Signing artifact alias changed');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;await symlink(resolve(target),alias,'dir');}
    await pinned(join(target,'identity.json'),{version:1,session,scenario:'default',name:o.name,custodyKey:bundle.peer.job.custodyKey,mode:'testnet-loan',trustedSetup:'fresh-enrollment-same-host-isolated-test-only',publicDepositsEnabled:false});
    await pinned(join(target,purpose+'-job.json'),{job});await pinned(join(target,'client/jobs',job+'.json'),bundle.peer.job);await pinned(join(target,'client','finished-'+job+'.bin'),await privateRead(join(o.home,'signing','finished-'+job+'.bin'),2_000_000));return {job,txid:signed.txid};
   });return signed;
  },
 };
}
