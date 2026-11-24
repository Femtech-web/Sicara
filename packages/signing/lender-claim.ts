/** One party's own exit from escrow: the lender after an unpaid default, the borrower after a
 * repaid one. Runs in that participant's process; the coordinator carries the redacted proposal. */
import {createHash} from 'node:crypto';
import {readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {privateDirectory,privateRead,privateSave,type LocalIdentity} from '../custody/companion-vault';
import {enrolledRole,enrollmentContext,checkEnrollmentAgreement} from '../custody/enrollment';
import {enrollmentChainTrust} from '../verification/chain-verification';
import {journalOperation} from '../custody/loan-journal';
import {sensitiveNative} from '../shared/sensitive-native';
import {verifyNoteWithSecondOperator} from '../verification/anchor-evidence';
import type {EscrowPolicy} from './escrow-admission';
import type {LiveEnrollment} from './enrolled-signing';
import type {CommonSettlementBinding} from '../verification/lock-settlement';
export type ClaimStep='claim-scan'|'claim-build'|'claim-import'|'claim-send'|'claim-confirm';
export type EscrowBundle={job:Record<string,unknown>;policy:EscrowPolicy};
export type ClaimAnchor={anchorHeight:number;blockHash:string;root:string};
export type EscrowExit=ClaimOperations;
export type ClaimOperations={scan:(transitionTxid:string)=>Promise<ClaimAnchor>;build:(input:{transitionTxid:string;binding:unknown;evidenceHeight:number})=>Promise<EscrowBundle>;importPeer:(bundle:EscrowBundle)=>Promise<void>;sign:(job:string,signal:AbortSignal)=>Promise<unknown>;send:(transitionTxid:string)=>Promise<{txid:string}>;confirm:(transitionTxid:string)=>Promise<{txid:string;confirmations:number;lenderReceiptVerified:boolean}>};
export const claimSteps:readonly ClaimStep[]=['claim-scan','claim-build','claim-import','claim-send','claim-confirm'];
type DefaultJob={id:string;mode:string;digest:string;custodyKey:string;escrowViewing:string;lenderPublicKey:string;minimumZats?:number;frozen:{maturity:number}};
const readJson=async<T>(path:string)=>JSON.parse((await privateRead(path,2_000_000)).toString()) as T;
/** This participant's own frozen default: the only source of the terms it will sign. */
async function ownDefault(custody:string){
 // A retired market can leave an unsigned job behind; the frozen decision names the real one.
 const names=await readdir(join(custody,'signing/jobs')),jobs=await Promise.all(names.map(n=>readJson<DefaultJob>(join(custody,'signing/jobs',n)))),found=(await Promise.all(jobs.filter(j=>j.mode==='testnet-default').map(async j=>{try{return (await readJson<{digest?:string}>(join(custody,'signing/loan-decisions',`${j.custodyKey}.default`))).digest===j.digest?j:null;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return null;throw e;}}))).filter(j=>j!==null);
 if(found.length!==1||typeof found[0].escrowViewing!=='string'||typeof found[0].lenderPublicKey!=='string'||!found[0].frozen)throw new Error('Exactly one frozen default required');
 const policy=await readJson<{utxo?:{birthday?:unknown}}>(join(custody,'signing/policies',found[0].id+'.json')),birthday=policy.utxo?.birthday;
 if(!Number.isSafeInteger(birthday))throw new Error('Default birthday missing');
 return {job:found[0],birthday:birthday as number};
}
/** Every peer rebuilds the escrow's origin from its own frozen records, so a coordinator
 * cannot point a signer at another loan, market, escrow key or schedule. */
export function checkEscrowImport(bundle:EscrowBundle,own:DefaultJob,market:Record<string,unknown>,escrowKey:string,trust:string){
 const {job:j,policy:p}=bundle;
 if(!['testnet-escrow-unpaid','testnet-escrow-paid'].includes(String(j.mode))||p.mode!==j.mode||p.version!==1||p.job!==j.id||p.digest!==j.digest||p.nullifier!==j.nullifier||p.escrowKey!==j.custodyKey||p.anchor!==j.anchor||j.expiry!==0||j.frozen!==undefined)throw new Error('Escrow job binding changed');
 if(p.escrowKey!==escrowKey||p.escrowFvk!==own.escrowViewing||p.maturity!==own.frozen.maturity||p.trust!==trust||(j.minimumZats??100_000)!==(own.minimumZats??100_000)||p.binding.custodyKey!==`0x${own.custodyKey}`)throw new Error('Escrow differs from this participant\'s frozen loan');
 if(!p.secondOperator||!Number.isSafeInteger(p.secondOperator.evidenceHeight))throw new Error('Second-operator evidence required');
 if(Object.entries(market).some(([k,v])=>p.binding[k as keyof CommonSettlementBinding]!==v))throw new Error('Escrow market differs from frozen loan');
}
async function saveNew(path:string,value:unknown){const bytes=Buffer.from(JSON.stringify(value));try{await privateSave(path,bytes);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||!(await privateRead(path,2_000_000)).equals(bytes))throw e;}}
async function importBundle(custody:string,escrow:string,identity:LocalIdentity,bundle:EscrowBundle,extra?:{draft:Record<string,unknown>;receiver:{fvk:string}}){
 await checkEnrollmentAgreement(escrow,identity);const own=await enrolledRole(escrow,identity),{job}=await ownDefault(custody);
 const market=await readJson<Record<string,unknown>>(join(custody,'signing',`market-${job.custodyKey}.json`)),pin=await readJson<LiveEnrollment>(join(escrow,'live-mode.json'));
 if(pin.session!==own.enrollment.loan||pin.context!==enrollmentContext(own.enrollment))throw new Error('Escrow live policy changed');
 checkEscrowImport(bundle,job,market,String(own.material.custodyKey),enrollmentChainTrust(pin));
 const s=join(escrow,'signing'),id=String(bundle.job.id);await privateDirectory(join(s,'policies'));
 await saveNew(join(s,'jobs',id+'.json'),bundle.job);await saveNew(join(s,'policies',id+'.json'),bundle.policy);
 await saveNew(join(s,'origin.json'),{custodyKey:bundle.policy.binding.custodyKey,escrowKey:bundle.policy.escrowKey,transitionTxid:bundle.policy.transitionTxid,maturity:bundle.policy.maturity,market});
 if(extra){await saveNew(join(s,`draft-${id}.json`),extra.draft);await saveNew(join(s,'receiver.json'),extra.receiver);}
 return {job:id,publicDepositsEnabled:false};
}
export async function lenderClaimStep(vault:string,binary:string,identity:LocalIdentity,loan:string,step:ClaimStep,input:{transitionTxid?:string;binding?:CommonSettlementBinding;evidenceHeight?:number;bundle?:EscrowBundle}){
 const custody=join(vault,'loans',loan,'custody'),escrow=join(vault,'loans',loan,'escrow');
 if(step==='claim-import')return journalOperation(escrow,identity,{action:step,job:input.bundle?.job.id},()=>importBundle(custody,escrow,identity,input.bundle!));
 const own=await enrolledRole(escrow,identity);if(own.role==='cosigner')throw new Error('Only the lender or borrower exits escrow');
 if(!/^[a-f0-9]{64}$/.test(input.transitionTxid??''))throw new Error('Default transaction required');
 const {job,birthday}=await ownDefault(custody),dir=join(escrow,'claim'),minimumZats=job.minimumZats??100_000,custodyPin=await readJson<LiveEnrollment>(join(custody,'live-mode.json'));
 // The borrower's refund returns to its funding wallet; the lender's claim to a key from its root.
 const receiver=own.role==='client'?{receiverFvk:(await readJson<{fvk:string}>(join(custody,'live/client/funding.json'))).fvk}:{lenderSeed:identity.seed.toString('hex'),lenderContext:custodyPin.context};
 const request=(action:string,signed?:string)=>({action,birthday,minimumZats,escrowFvk:job.escrowViewing,defaultDigest:job.digest,maturity:job.frozen.maturity,transitionTxid:input.transitionTxid,lenderPublicKey:job.lenderPublicKey,...receiver,...(signed?{signedTransaction:signed}:{})});
 const call=(action:string,signed?:string,sending=false)=>sensitiveNative(binary,['--lender-claim',dir,...(sending?['--send-isolated-test']:[])],request(action,signed));
 if(step==='claim-scan'){
  const r=await journalOperation(escrow,identity,{action:step},async()=>{await privateDirectory(dir);return call('scan');}),note=r.note as {cmx:string;height:number;nullifier:string};
  await verifyNoteWithSecondOperator({binary,fromHeight:note.height,toHeight:Number(r.anchorHeight),toHash:String(r.blockHash),nullifier:note.nullifier,cmx:note.cmx,noteHeight:note.height},AbortSignal.timeout(120_000));
  return {anchorHeight:r.anchorHeight,blockHash:r.blockHash,root:r.root};
 }
 if(step==='claim-build')return journalOperation(escrow,identity,{action:step},async()=>{
  if(!input.binding||!Number.isSafeInteger(input.evidenceHeight))throw new Error('Claim needs its loan binding and evidence');
  const r=await call('build'),draft=r.draft as {digest:string;redactedPczt:string;nullifier:string;alpha:string;custodyKey:string;anchor:string};
  const mode=own.role==='client'?'testnet-escrow-paid' as const:'testnet-escrow-unpaid' as const,id=createHash('sha256').update(`sicara:${loan}:default:${mode}:${draft.digest}`).digest('hex').slice(0,32);
  const custodyTrust=enrollmentChainTrust(custodyPin);
  const peer:EscrowBundle={job:{version:1,id,mode,pczt:draft.redactedPczt,digest:draft.digest,nullifier:draft.nullifier,alpha:draft.alpha,custodyKey:draft.custodyKey,expiry:0,anchor:draft.anchor,minimumZats},policy:{version:1,job:id,mode,trust:custodyTrust,digest:draft.digest,nullifier:draft.nullifier,escrowKey:draft.custodyKey,anchor:draft.anchor,anchorHeight:r.anchorHeight as number,anchorHash:r.blockHash as string,transitionTxid:input.transitionTxid!,maturity:job.frozen.maturity,escrowFvk:job.escrowViewing,binding:input.binding,secondOperator:{evidenceHeight:input.evidenceHeight!}}};
  await importBundle(custody,escrow,identity,peer,{draft:r.draft as Record<string,unknown>,receiver:{fvk:String(r.receiverFvk)}});
  return peer;
 });
 const names=await readdir(join(escrow,'signing/jobs'));if(names.length!==1)throw new Error('Exactly one claim job required');
 const raw=(await privateRead(join(escrow,'signing',`finished-${names[0].replace('.json','')}.bin`),2_000_000)).toString('hex');
 if(step==='claim-send')return journalOperation(escrow,identity,{action:step},async()=>{const r=await call('send',raw,true);if(r.state!=='lender-claim-sent')throw new Error('Claim send stopped');return {txid:r.txid,state:r.state};});
 const r=await call('confirm',raw);return {txid:r.txid,state:r.state,confirmations:r.confirmations,lenderReceiptVerified:r.lenderReceiptVerified===true};
}
