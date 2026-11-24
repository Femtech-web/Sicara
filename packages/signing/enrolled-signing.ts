/** Sealed role keys are decrypted only inside that participant's local process. */
import {join} from 'node:path';
import {privateDirectory,privateSave,privateRead,type LocalIdentity} from '../custody/companion-vault';
import {enrolledRole,enrollmentContext,checkEnrollmentAgreement} from '../custody/enrollment';
import {nativeCall} from '../shared/native-process';import {type RoundRequest} from './native-role';
import {enrollmentChainTrust,rpcOutage,VerificationUnavailable,type ChainTrust} from '../verification/chain-verification';
import {sensitiveNative} from '../shared/sensitive-native';
import {assertLocalConsent} from '../custody/local-consent';
import {admitRole} from './role-admission';
import {journalOperation,assertJournalReady} from '../custody/loan-journal';
async function pinned(path:string,value:unknown){const bytes=Buffer.from(JSON.stringify(value));try{await privateSave(path,bytes);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||!(await privateRead(path,2_000_000)).equals(bytes))throw e;}}
export async function publishEnrolledRole(home:string,identity:LocalIdentity){
 if(identity.mode!=='active')throw new Error('New enrollment requires active identity');const r=await enrolledRole(home,identity),signing=join(home,'signing');await privateDirectory(signing);await privateDirectory(join(signing,'jobs'));
 await pinned(join(signing,'role.json'),{version:1,role:r.role,mode:'offline-fixture',group:r.material.group,custodyKey:r.material.custodyKey,sealed:true});
 if(r.role==='client')await pinned(join(signing,'enrolled-client.json'),{context:enrollmentContext(r.enrollment),identity:identity.publicKey});
 return {role:r.role,custodyKey:r.material.custodyKey,threshold:2,participants:3,broadcastEnabled:false};
}
export async function enrolledFixture(home:string,binary:string,identity:LocalIdentity){
 await checkEnrollmentAgreement(home,identity);
 return journalOperation(home,identity,{action:'synthetic-note-fixture'},async()=>{
  const r=await enrolledRole(home,identity);if(r.role!=='client'||typeof r.material.fvk!=='string')throw new Error('Private client only');
  const result=await sensitiveNative(binary,['--enrolled-fixture',join(home,'signing')],{group:r.material.group,fvk:r.material.fvk});if(result.publicDepositsEnabled!==false||result.broadcastEnabled!==false||!result.job||typeof result.job!=='object')throw new Error('Invalid fixture preparation');return result.job as Record<string,unknown>;
 });
}
export async function enrollJob(home:string,identity:LocalIdentity,job:Record<string,unknown>){
 await checkEnrollmentAgreement(home,identity);
 return journalOperation(home,identity,{action:'import-job',job},async()=>{
  const r=await enrolledRole(home,identity);if(typeof job.id!=='string'||!/^[a-f0-9]{32}$/.test(job.id)||job.mode!=='offline-fixture'||job.custodyKey!==r.material.custodyKey)throw new Error('Wrong enrollment job');await privateSave(join(home,'signing','jobs',job.id+'.json'),JSON.stringify(job));return {job:job.id};
 });
}
export async function enrolledRound(home:string,binary:string,identity:LocalIdentity,request:RoundRequest,rpc?:string,signal?:AbortSignal){
 if(request.admission!==undefined)throw new Error('Caller cannot provide admission');await checkEnrollmentAgreement(home,identity);
 // Recovery and fresh users both require current peer agreement before reserving nonces.
 await assertJournalReady(home,identity);
 const r=await enrolledRole(home,identity);if(r.role==='client')await assertLocalConsent(join(home,'signing'),request.job);
 const meta=JSON.parse((await privateRead(join(home,'signing','role.json'))).toString());if(meta.role!==r.role||meta.group!==r.material.group||meta.custodyKey!==r.material.custodyKey||meta.sealed!==true||meta.mode!=='offline-fixture')throw new Error('Role metadata changed');
 let live:LiveEnrollment|undefined;try{live=JSON.parse((await privateRead(join(home,'live-mode.json'))).toString());}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 const j=JSON.parse((await privateRead(join(home,'signing','jobs',request.job+'.json'),2_000_000)).toString());
 if(live){if(!rpc||live.session!==r.enrollment.loan||live.context!==enrollmentContext(r.enrollment)||!['testnet-default','testnet-paid-return','testnet-escrow-unpaid','testnet-escrow-paid'].includes(j.mode))throw new Error('Live signing requires its own pinned admission');}else if(j.mode!=='offline-fixture'||request.action==='transparent')throw new Error('No live configuration for this role');
 if(live){const policy=JSON.parse((await privateRead(join(home,'signing','policies',request.job+'.json'))).toString());if(policy.trust!==enrollmentChainTrust(live))throw new Error('Signing trust policy changed');}
 const result=await journalOperation(home,identity,request,async()=>{
  let admission:string|undefined;try{admission=live?await admitRole(join(home,'signing'),request.job,binary,rpc,request.partner??'cosigner'):undefined;}catch(e){return {admissionRejected:true,verificationUnavailable:e instanceof VerificationUnavailable||rpcOutage(e),broadcastEnabled:false};}
  return nativeCall(binary,['--sealed-role-round',join(home,'signing')],{role:{version:1,role:r.role,mode:live?'testnet-loan':'offline-fixture',keyPackage:r.material.keyPackage,group:r.material.group},request:{...request,...(admission?{admission}:{})},...(request.action==='transparent'?{lender_seed:identity.seed.toString('hex'),lender_context:enrollmentContext(r.enrollment)}:{})},signal);
 });if(result.verificationUnavailable===true)throw new VerificationUnavailable();if(result.admissionRejected===true)throw new Error('Fresh live admission rejected before nonce creation');return result;
}

/** A signer's checks with nothing written, so a slow or failing check can neither strand the
 * client on a decision the others never accepted nor leave a journal entry open. */
export async function checkEnrolledJob(home:string,binary:string,identity:LocalIdentity,job:string,rpc:string|undefined){
 await assertJournalReady(home,identity);await admitRole(join(home,'signing'),job,binary,rpc,'cosigner',true);return {job,ready:true};
}
export type LiveEnrollment={version:1;session:string;context:string;lenderPublicKey:string;chainTrust?:ChainTrust};
export async function configureEnrolledLive(home:string,identity:LocalIdentity,pin:LiveEnrollment){
 await checkEnrollmentAgreement(home,identity);const r=await enrolledRole(home,identity);
 enrollmentChainTrust(pin);
 if(Object.keys(pin).sort().join(',')!==(pin.chainTrust===undefined?'context,lenderPublicKey,session,version':'chainTrust,context,lenderPublicKey,session,version')||pin.version!==1||pin.session!==r.enrollment.loan||pin.context!==enrollmentContext(r.enrollment)||!/^0[23][a-f0-9]{64}$/.test(pin.lenderPublicKey))throw new Error('Live enrollment pin differs from group');
 const jobs=await (await import('node:fs/promises')).readdir(join(home,'signing','jobs'));if(jobs.length)throw new Error('Cannot promote an existing signing slot');
 return journalOperation(home,identity,{action:'configure-isolated-live',pin},async()=>{await privateSave(join(home,'live-mode.json'),JSON.stringify(pin));return {state:'isolated-live-policy-pinned',publicDepositsEnabled:false};});
}
export async function importEnrolledLiveJob(home:string,identity:LocalIdentity,input:{job:Record<string,unknown>;policy:Record<string,unknown>;draft?:Record<string,unknown>;receiver?:Record<string,unknown>}){
 await checkEnrollmentAgreement(home,identity);const r=await enrolledRole(home,identity),pin=JSON.parse((await privateRead(join(home,'live-mode.json'))).toString()) as LiveEnrollment,j=input.job,p=input.policy;
 if(pin.session!==r.enrollment.loan||pin.context!==enrollmentContext(r.enrollment)||typeof j.id!=='string'||!/^[a-f0-9]{32}$/.test(j.id)||!['testnet-default','testnet-paid-return'].includes(String(j.mode))||j.custodyKey!==r.material.custodyKey||p.job!==j.id||p.digest!==j.digest||p.custodyKey!==j.custodyKey||j.mode==='testnet-default'&&j.lenderPublicKey!==pin.lenderPublicKey||p.trust!==enrollmentChainTrust(pin))throw new Error('Live job binding changed');
 const jobFields=['version','id','mode','pczt','digest','nullifier','alpha','custodyKey','expiry','anchor','frozen','escrowViewing','escrowGroup','lenderPublicKey','minimumZats'];
 const policyFields=['scope','job','market','trust','digest','anchor','expiry','anchorHeight','anchorHash','nullifier','custodyKey','binding','allowBackup','releaseCutoff','utxo','secondOperator'];
 if(Object.keys(j).some(k=>!jobFields.includes(k))||Object.keys(p).some(k=>!policyFields.includes(k))||j.version!==1||typeof j.pczt!=='string'||!/^([a-f0-9]{2})+$/.test(j.pczt)||j.pczt.length>150_000||['digest','nullifier','custodyKey','anchor'].some(k=>typeof j[k]!=='string'||!/^[a-f0-9]{64}$/.test(j[k] as string)))throw new Error('Malformed live enrollment bundle');
 if(r.role==='client'&&(!input.draft||input.draft.digest!==j.digest||input.draft.redactedPczt!==j.pczt||input.draft.custodyKey!==j.custodyKey||!input.receiver||typeof input.receiver.fvk!=='string'))throw new Error('Private client draft required');
 if(r.role!=='client'&&(input.draft!==undefined||input.receiver!==undefined))throw new Error('Peer must not receive private client material');
 // A retry brings the same bytes, which an earlier entry already recorded.
 const same=async(path:string,value:unknown)=>{try{return (await privateRead(join(home,'signing',path),2_000_000)).equals(Buffer.from(JSON.stringify(value)));}catch{return false;}};
 if(await same(`jobs/${j.id}.json`,j)&&await same(`policies/${j.id}.json`,p)&&(r.role!=='client'||await same(`draft-${j.id}.json`,input.draft)&&await same('receiver.json',input.receiver)))return {job:j.id,mode:j.mode,publicDepositsEnabled:false};
 return journalOperation(home,identity,{action:'import-live-job',job:j,policy:p},async()=>{
  const s=join(home,'signing');await privateDirectory(join(s,'policies'));await pinned(join(s,'jobs',String(j.id)+'.json'),j);await pinned(join(s,'policies',String(j.id)+'.json'),p);
  if(r.role==='client'){await pinned(join(s,`draft-${j.id}.json`),input.draft);await pinned(join(s,'receiver.json'),input.receiver);}
  return {job:j.id,mode:j.mode,publicDepositsEnabled:false};
 });
}
