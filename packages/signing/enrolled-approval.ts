/** Device-only approvals; never exposed as an HTTP approval endpoint. */
import {join} from 'node:path';
import {createPublicKey,verify,randomBytes} from 'node:crypto';
import {privateRead,privateSave,privateDirectory,type LocalIdentity} from '../custody/companion-vault';
import {assertJournalReady} from '../custody/loan-journal';
import {assertEnrolledAlias} from './enrolled-live-session';
import {nativeCall} from '../shared/native-process';
import {approveContext,reviewContext,assertLocalConsent} from '../custody/local-consent';
export class LocalApprovalRequired extends Error {constructor(public purpose:'deposit'|'default'|'return'|'refund',public id:string){super('Review and approve this transaction in the local companion terminal.');}}
export async function reviewEnrolledDeposit(root:string,home:string,binary:string,identity:LocalIdentity){await assertJournalReady(home,identity);const {session}=await assertEnrolledAlias(root,home,identity);return nativeCall(binary,['--review-enrolled-deposit'],{session});}
export async function approveEnrolledDeposit(root:string,home:string,binary:string,identity:LocalIdentity,expectedHash:string){
 const reviewed=await reviewEnrolledDeposit(root,home,binary,identity);if(reviewed.packetHash!==expectedHash||identity.mode!=='active')throw new Error('Deposit review changed');
 const message=Buffer.from(JSON.stringify({scope:'sicara-enrolled-deposit-v1',session:reviewed.session,packetHash:expectedHash,approvedAt:Date.now()}));await privateDirectory(join(home,'consents'));await privateSave(join(home,'consents',randomBytes(16).toString('hex')+'.json'),JSON.stringify({message:message.toString('hex'),signature:identity.sign(message)}));
}
export async function assertEnrolledDepositApproval(root:string,home:string,binary:string,identity:LocalIdentity){
 const reviewed=await reviewEnrolledDeposit(root,home,binary,identity);const {readdir}=await import('node:fs/promises');let names:string[]=[];try{names=await readdir(join(home,'consents'));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 if(names.length>1000)throw new Error('Approval history exceeded');
 for(const name of names){if(!/^[a-f0-9]{32}\.json$/.test(name))continue;const v=JSON.parse((await privateRead(join(home,'consents',name))).toString()),m=Buffer.from(v.message,'hex');if(!verify(null,m,createPublicKey({key:Buffer.from(identity.publicKey,'hex'),format:'der',type:'spki'}),Buffer.from(v.signature,'hex')))continue;const p=JSON.parse(m.toString());if(Object.keys(p).sort().join(',')==='approvedAt,packetHash,scope,session'&&p.scope==='sicara-enrolled-deposit-v1'&&p.session===reviewed.session&&p.packetHash===reviewed.packetHash&&Number.isSafeInteger(p.approvedAt)&&p.approvedAt<=Date.now()&&Date.now()<p.approvedAt+900_000)return;}
 throw new LocalApprovalRequired('deposit',String(reviewed.packetHash));
}
export async function reviewEnrolledSigning(home:string,binary:string,identity:LocalIdentity,job:string){
 await assertJournalReady(home,identity);const dir=join(home,'signing'),context=await reviewContext(dir,job),j=context.job;
 const receiver=JSON.parse((await privateRead(join(dir,'receiver.json'))).toString());
 const output=await nativeCall(binary,['--review-client'],{fullPczt:j.pczt,receiverFvk:receiver.fvk}),effects=await nativeCall(binary,['--inspect-lock'],{custodyKey:j.custodyKey,nullifier:j.nullifier,pczt:j.pczt});
 if(output.digest!==j.digest||effects.digest!==j.digest||effects.plaintextPresent!==false||(j.mode==='testnet-default'?(effects.lockTime!==j.frozen?.maturity||effects.expiryHeight!==0):effects.privateReturnPolicyVerified!==true))throw new Error('Signing review rejected');
 return {context,output:{...output,expiry:effects.expiryHeight,job,mode:j.mode}};
}
export async function approveEnrolledSigning(home:string,vault:string,binary:string,identity:LocalIdentity,job:string,expectedDigest:string){const r=await reviewEnrolledSigning(home,binary,identity,job);if(r.context.job.digest!==expectedDigest)throw new Error('Signing review changed');await approveContext(join(home,'signing'),job,vault,identity,Buffer.from(JSON.stringify(r.context.statement)));}
export async function requireEnrolledSigningApproval(home:string,job:string,purpose:'default'|'return'|'refund'){try{await assertLocalConsent(join(home,'signing'),job);}catch{throw new LocalApprovalRequired(purpose,job);}}
