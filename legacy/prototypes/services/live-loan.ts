/** Explicitly pinned, same-host test runner. Never a public deposit endpoint. */
import {execFile} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {CommonCeilingSettlementVerifier,type CommonSettlementBinding} from '../../../packages/verification/lock-settlement';
import type {LiveLoan,RecoveryAction} from '../../../packages/model/live-loan';
export type RecoveryRunner={run:(action:RecoveryAction,signal:AbortSignal)=>Promise<void>;snapshot:()=>LiveLoan};
export async function recoveryRunner(root:string,session:string,scenario:string,allowActions:boolean):Promise<RecoveryRunner>{
 if(!/^[a-f0-9]{32}$/.test(session)||!['release','default','recovery'].includes(scenario))throw new Error('Invalid pinned session');
 const directory=join(root,'.local/isolated-live',session);
 const read=async(role:string,name:string)=>JSON.parse(await readFile(join(directory,role,name),'utf8'));
 const binding=await read('public',`${scenario}-loan-binding.json`) as Omit<CommonSettlementBinding,'settlementTx'> & {settlementTx?:unknown};
 const frozen=await read('public',`${scenario}-frozen-default.json`);
 if('settlementTx' in binding||frozen.session!==session||frozen.scenario!==scenario||binding.custodyKey!==`0x${frozen.custodyKey}`)throw new Error('Not an unpaid isolated loan');
 const rpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL;
 if(!rpc)throw new Error('Missing settlement RPC');
 let loan:LiveLoan={session,scenario,pool:binding.pool,loanId:binding.loanId,phase:'unchecked',tip:null,maturity:frozen.maturityHeight,transitionConfirmations:0,defaultTxid:frozen.defaultTxid,claimTxid:null,verifiedAt:null,actionsEnabled:allowActions,lenderReceiptVerified:false,borrowerSurplusVerified:false};
 const invoke=async(action:string,signal:AbortSignal)=>{
  const sending=['unpaid-transition','unpaid-broadcast'].includes(action);
  const {stdout}=await promisify(execFile)(process.execPath,['--import','tsx',join(root,'legacy/prototypes/isolated/unpaid-return.ts'),action,session,scenario,'--trusted-test-source',...(sending?['--send-isolated-test']:[])],{cwd:root,env:process.env,signal,timeout:180_000,maxBuffer:32_000});
  const r=JSON.parse(stdout);
  if(r.publicDepositsEnabled!==false||r.broadcastEnabled!==sending||/fvk|keyPackage|rawTransaction|spendingKey/i.test(stdout))throw new Error('Unsafe runner result');
  return r;
 };
 const inspect=async(signal:AbortSignal)=>{
  await new CommonCeilingSettlementVerifier(rpc).verifyUnsettledAfterCutoff(binding);
  const r=await invoke('unpaid-status',signal);
  if(!Number.isSafeInteger(r.tip)||r.tip<1||r.maturityHeight!==loan.maturity||r.defaultHeight!==null&&(!Number.isSafeInteger(r.defaultHeight)||r.defaultHeight<0||r.defaultHeight>r.tip))throw new Error('Invalid recovery observation');
  const confirmations=r.defaultHeight>0?r.tip-r.defaultHeight+1:0;
  let phase:LiveLoan['phase']=confirmations>=10?'prepare':'waiting-transition';
  let claimTxid:string|null=null;
  if(confirmations>=10){
   try{const draft=await read('lender',`${scenario}-unpaid-claim-draft.json`);if(!/^[a-f0-9]{64}$/.test(draft.digest))throw new Error();phase='sign';}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
   try{const packet=await read('lender',`${scenario}-unpaid-claim-signed.json`);if(!/^[a-f0-9]{64}$/.test(packet.txid))throw new Error();claimTxid=packet.txid;phase='broadcast';}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  }
  if(claimTxid){
   try{const sent=await read('public',`${scenario}-backup-unpaid-claim-broadcast.json`);if(sent.txid!==claimTxid||sent.session!==session||sent.scenario!==scenario||sent.broadcastEnabled!==true)throw new Error('Claim send record changed');phase='confirm';}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
  }
  loan={...loan,tip:r.tip,transitionConfirmations:confirmations,claimTxid,phase,verifiedAt:Date.now(),lenderReceiptVerified:false,borrowerSurplusVerified:false};
 };
 const confirm=async(signal:AbortSignal)=>{
  const result=await invoke('unpaid-confirm',signal);
  if(result.state!=='unpaid-lender-recovery-confirmed'||result.session!==session||result.scenario!==scenario||result.transitionTxid!==loan.defaultTxid||result.claimTxid!==loan.claimTxid||result.lenderReceiptVerified!==true||result.borrowerSurplusVerified!==true||result.escrowSpent!==true||!Number.isSafeInteger(result.confirmations)||result.confirmations<10)throw new Error('Recipient verification missing');
  loan={...loan,phase:'complete',verifiedAt:Date.now(),lenderReceiptVerified:true,borrowerSurplusVerified:true};
 };
 return {snapshot:()=>({...loan}),run:async(action,signal)=>{
  if(action!=='refresh'&&!allowActions)throw new Error('Read-only runner');
  try{
   // Every request rechecks the actual chain; UI labels never grant entitlement.
   await inspect(signal);
   if(action==='refresh'){
    // A saved completion is only a hint to perform fresh recipient scans.
    // Restarts never promote a local JSON flag into chain verification.
    try{await read('public',`${scenario}-unpaid-recovery-confirmed.json`);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e;}
    await confirm(signal);return;
   }
   const expected={transition:'waiting-transition',prepare:'prepare',sign:'sign',broadcast:'broadcast',confirm:loan.phase==='confirm'?'confirm':'broadcast'} as const;
   if(loan.phase!==expected[action])throw new Error('Wrong recovery stage');
   if(action==='transition'&&(loan.tip===null||loan.tip<loan.maturity))throw new Error('Maturity not reached');
   if(action==='confirm'){
    await confirm(signal);
   }else{await invoke(`unpaid-${action}`,signal);await inspect(signal);}
  }catch{loan={...loan,phase:'blocked',verifiedAt:null,lenderReceiptVerified:false,borrowerSurplusVerified:false};throw new Error('Recovery stopped. Preserve the session and refresh before retrying.');}
 }};
}
