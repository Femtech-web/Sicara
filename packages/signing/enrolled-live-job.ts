/** Runs on the borrower's device. Public bundles contain no input viewing keys or shares. */
import {VerificationUnavailable} from '../verification/chain-verification';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {privateRead,type LocalIdentity} from '../custody/companion-vault';
import {assertEnrolledAlias} from './enrolled-live-session';
import {assertJournalReady,journalOperation} from '../custody/loan-journal';
import {loanNative} from './loan-native';
import {assertEnrolledDepositApproval} from './enrolled-approval';
import {enrollmentChainTrust} from '../verification/chain-verification';
import type {RolePolicy} from './role-admission';
const hash=(v:Uint8Array|string)=>createHash('sha256').update(v).digest('hex');
export async function enrolledNativeStep(root:string,home:string,identity:LocalIdentity,action:string,sending=false,extra:Record<string,string>={},signal?:AbortSignal){
 const allowed=['scan','prepare-lock','prepare-unpaid-service-lock','prepare-split','broadcast-split','service-freeze','unpaid-early','unpaid-early-reconcile','unpaid-early-diagnose','service-import-return','service-send-return','confirm-settled-release','fresh-deposit-prepare','fresh-send','unpaid-status','unpaid-audit','unpaid-transition','backup-audit','backup-transition'];
 if(!allowed.includes(action)||Object.keys(extra).some(k=>!['scenario','source','admission'].includes(k))||extra.admission!==undefined&&!/^[a-f0-9]{32}$/.test(extra.admission)||extra.scenario!==undefined&&!['funding','default','deposit'].includes(extra.scenario)||extra.source!==undefined&&!/^[a-z0-9-]{1,48}$/.test(extra.source))throw new Error('Unpinned enrolled action');
 if(sending&&!['broadcast-split','unpaid-early','unpaid-early-reconcile','unpaid-early-diagnose','unpaid-transition','backup-transition','service-send-return','fresh-send'].includes(action))throw new Error('Unexpected enrolled broadcast');
 if(action==='fresh-send'){if(extra.scenario!=='deposit')throw new Error('Only the enrolled deposit may be broadcast');await assertEnrolledDepositApproval(root,home,join(root,'.local/native-target/release/sicara-native'),identity);}
 const {session}=await assertEnrolledAlias(root,home,identity);
 // A failed step that sends nothing closes its entry, or a brief outage would block the journal.
 // A send stays open: its outcome is unknown until checked. The early default test is the
 // exception: consensus refuses that transaction before maturity, so it cannot take effect.
 const result=await journalOperation<Record<string,unknown>>(home,identity,{action:'native-loan-step',step:action,sending,extra},async()=>{try{return await loanNative(root,{...extra,action,session},sending,signal);}catch(e){if(sending&&!action.startsWith('unpaid-early'))throw e;return e instanceof VerificationUnavailable?{nativeUnavailable:true}:{nativeStopped:(e as Error).message};}});
 if(result.nativeUnavailable===true)throw new VerificationUnavailable();if(typeof result.nativeStopped==='string')throw new Error(result.nativeStopped);return result;
}
export async function prepareEnrolledLiveJob(root:string,home:string,identity:LocalIdentity,purpose:'default'|'return'){
 await assertJournalReady(home,identity);const {session,directory}=await assertEnrolledAlias(root,home,identity);
 const read=async(role:string,file:string)=>JSON.parse((await privateRead(join(directory,role,file),2_000_000)).toString());
 const group=await read('public','default.json'),draft=await read('client',`default-${purpose==='default'?'default':'release'}-draft.json`),scan=await read('client','default-scan.json'),split=await read('client','funding-split.json'),client=await read('client','default.json'),receiver=await read('client','funding.json'),lender=await read('public','lender.json');
 if(group.sealedEnrollment!==true||client.sealedEnrollment!==true||client.keyPackage!==undefined||group.network!=='zcash-testnet'||draft.custodyKey!==group.custodyKey||purpose==='default'&&scan.root!==draft.anchor||split.session!==session||scan.scenario!=='default'||!/^0[23][a-f0-9]{64}$/.test(lender.publicKey)||!/^tm[1-9A-HJ-NP-Za-km-z]{33}$/.test(lender.address))throw new Error('Enrolled loan binding changed');
 const publicKey=lender.publicKey,address=lender.address,script=`76a914${createHash('ripemd160').update(createHash('sha256').update(Buffer.from(publicKey,'hex')).digest()).digest('hex')}88ac`;
 const outpoint=Buffer.alloc(36);if(!/^[a-f0-9]{64}$/.test(split.txid)||!Number.isSafeInteger(split.lenderOutputIndex??0)||(split.lenderOutputIndex??0)<0||(split.lenderOutputIndex??0)>0xffffffff)throw new Error('Invalid funding outpoint');Buffer.from(split.txid,'hex').reverse().copy(outpoint);outpoint.writeUInt32LE(split.lenderOutputIndex??0,32);
 const signed=purpose==='return'?await read('client','default-signed-default.json'):undefined;
 const frozen=purpose==='default'?{version:1,custody_key:draft.custodyKey,nullifier:draft.nullifier,digest:draft.digest,lender_outpoint:hash(outpoint),maturity:draft.maturity,release_cutoff:draft.releaseCutoff}:signed.frozen;
 if(frozen.custody_key!==draft.custodyKey||frozen.nullifier!==draft.nullifier||frozen.release_cutoff!==draft.releaseCutoff)throw new Error('Frozen enrollment changed');
 const jobId=hash(`sicara:${session}:${purpose}:${draft.digest}`).slice(0,32),anchor=purpose==='default'?{height:scan.anchorHeight,hash:scan.blockHash}:{height:signed.anchorHeight,hash:signed.anchorHash};
 const state=await read('public','default-sepolia.json'),config=await read('public','default-market.json'),market={pool:state.pool,loanId:state.loanId,borrower:state.borrower,runtimeCodeHash:state.runtimeCodeHash,repaymentCutoff:config.repaymentCutoff,settlementCutoff:config.settlementCutoff};
 const binding=purpose==='return'?await read('public','default-loan-binding.json'):undefined;if(purpose==='return'&&!binding?.settlementTx)throw new Error('Confirmed repayment binding required');
 const enrolledPolicy=JSON.parse((await privateRead(join(directory,'session.json'))).toString()) as {minimumZats?:number};
 let secondOperator:{evidenceHeight:number}|undefined;
 if(enrolledPolicy.minimumZats!==undefined&&enrolledPolicy.minimumZats!==100_000){const e=await read('public','default-anchor-evidence.json');if(e.root!==draft.anchor)throw new Error('Evidence does not cover this root');secondOperator={evidenceHeight:e.evidenceHeight};}
 const verifierPin=JSON.parse((await privateRead(join(home,'live-mode.json'))).toString());
 const policy:RolePolicy={scope:purpose==='default'?'locked-default':'paid-shielded-return',job:jobId,market,trust:enrollmentChainTrust(verifierPin),digest:draft.digest,anchor:draft.anchor,expiry:purpose==='default'?0:draft.releaseCutoff,anchorHeight:anchor.height,anchorHash:anchor.hash,nullifier:draft.nullifier,custodyKey:draft.custodyKey,...(secondOperator?{secondOperator}:{}),...(binding?{binding}:{}),...(purpose==='default'?{releaseCutoff:draft.releaseCutoff,utxo:{address,txid:split.txid,index:split.lenderOutputIndex??0,script,birthday:group.birthday}}:{})};
 const job={version:1,id:jobId,mode:purpose==='default'?'testnet-default':'testnet-paid-return',pczt:draft.redactedPczt,digest:draft.digest,nullifier:draft.nullifier,alpha:draft.alpha,custodyKey:draft.custodyKey,expiry:policy.expiry,anchor:draft.anchor,frozen,escrowViewing:purpose==='default'?client.escrowFvk:null,escrowGroup:purpose==='default'?group.escrowGroup:null,lenderPublicKey:purpose==='default'?publicKey:null,...(enrolledPolicy.minimumZats!==undefined&&enrolledPolicy.minimumZats!==100_000?{minimumZats:enrolledPolicy.minimumZats}:{})};
 // escrowViewing reveals the public-policy minimum destination only, not the
 // pledged input amount. This is intentional and must remain in the threat model.
 return {peer:{job,policy},client:{job,policy,draft,receiver:{fvk:receiver.fvk}}};
}
