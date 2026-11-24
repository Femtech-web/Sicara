import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,mkdir,writeFile,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {Hex} from 'viem';
import {type BackupProposal} from '../../../packages/signing/backup-admission';
import {admitUnpaid} from '../../../packages/signing/unpaid-admission';
import type {CommonSettlementBinding} from '../../../packages/verification/lock-settlement';
const h=(n:number)=>n.toString(16).padStart(64,'0');
const session='12'.repeat(16),scenario='default',escrowKey=h(20);
const frozen={session,scenario,commonMinimumVerified:true,custodyKey:h(1),defaultDigest:h(2),defaultTxid:h(3),nullifier:h(4),maturityHeight:1000};
const transition:BackupProposal={version:1,session,scenario,stage:'transition',digest:frozen.defaultDigest,proposalHash:h(5),escrowKey,nullifier:frozen.nullifier,privateOutputPolicyVerified:true,broadcastEnabled:false,independentOperators:false,custodyKey:frozen.custodyKey,txid:frozen.defaultTxid,maturityHeight:1000};
const binding:CommonSettlementBinding={pool:`0x${'11'.repeat(20)}`,runtimeCodeHash:`0x${h(6)}`,loanId:`0x${h(7)}`,borrower:`0x${'22'.repeat(20)}`,claim:`0x${h(8)}`,custodyKey:`0x${frozen.custodyKey}`,policy:`0x${h(9)}`,registrationTx:`0x${h(10)}`,registrationBlockHash:`0x${h(11)}`,settlementTx:`0x${h(12)}`,repaymentCutoff:1000,settlementCutoff:1200};
const outcome={kind:'verified-unsettled-after-cutoff' as const,binding,observedBlock:100n,observedBlockHash:`0x${h(13)}` as Hex,tip:120n};
const bytes='0102';
const refund:BackupProposal={version:1,session,scenario,stage:'refund',digest:h(14),proposalHash:createHash('sha256').update(Buffer.from(bytes,'hex')).digest('hex'),escrowKey,nullifier:h(15),redactedPczt:bytes,privateOutputPolicyVerified:true,broadcastEnabled:false,independentOperators:false};
async function fixture(){
 const directory=await mkdtemp(join(tmpdir(),'sicara-backup-admission-'));
 for(const role of ['public','cosigner','lender'])await mkdir(join(directory,role),{mode:0o700});
 const save=async(name:string,value:unknown)=>writeFile(join(directory,'public',name),JSON.stringify(value),{mode:0o600});
 const {settlementTx,...unpaidBinding}=binding;void settlementTx;
 await save(`${scenario}-loan-binding.json`,unpaidBinding);
 await save(`${scenario}-frozen-default.json`,frozen);
 await save(`${scenario}.json`,{custodyKey:frozen.custodyKey,escrowKey});
 await save(`${scenario}-unpaid-transition-proposal.json`,transition);
 await save(`${scenario}-unpaid-claim-proposal.json`,refund);
 return {directory,save};
}
const effects=async()=>({digest:refund.digest,nullifier:refund.nullifier,expiryHeight:0,lockTime:0,shieldedOnly:true,fee:10000,actions:2,plaintextPresent:false,privateReturnPolicyVerified:true});

test('lender admission requires canonical nonzero debt and authorizes only the exact claim',async()=>{
 const {directory}=await fixture();
 try{
  const token=await admitUnpaid(directory,session,scenario,'unpaid-sign',{verifyUnsettledAfterCutoff:async()=>outcome},effects);
  const first=JSON.parse(await readFile(join(directory,'cosigner',`${scenario}-unpaid-claim-admission-${token}.json`),'utf8'));
  const second=JSON.parse(await readFile(join(directory,'lender',`${scenario}-unpaid-claim-admission-${token}.json`),'utf8'));
  assert.deepEqual(first,second);assert.equal(first.partner,'lender');assert.equal(first.scope,'canonical-unpaid-escrow-admission');assert.equal(first.digest,refund.digest);
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('missing proof, paid binding, reorg and invalid effects never authorize lender recovery',async()=>{
 const {directory,save}=await fixture();
 try{
  await assert.rejects(admitUnpaid(directory,session,scenario,'unpaid-transition',{verifyUnsettledAfterCutoff:async()=>{throw new Error('Pending is not default');}},effects),/Pending/);
  let reads=0;
  await assert.rejects(admitUnpaid(directory,session,scenario,'unpaid-transition',{verifyUnsettledAfterCutoff:async()=>++reads===1?outcome:{...outcome,observedBlockHash:`0x${h(99)}` as Hex}},effects),/observation changed/);
  for(const bad of [{plaintextPresent:true},{fee:20000},{shieldedOnly:false},{digest:h(99)}])await assert.rejects(admitUnpaid(directory,session,scenario,'unpaid-sign',{verifyUnsettledAfterCutoff:async()=>outcome},async()=>({...await effects(),...bad})),/effects rejected/);
  await save(`${scenario}-loan-binding.json`,binding);
  await assert.rejects(admitUnpaid(directory,session,scenario,'unpaid-sign',{verifyUnsettledAfterCutoff:async()=>outcome},effects),/Repaid binding/);
  assert.deepEqual(await readdir(join(directory,'cosigner')),[]);assert.deepEqual(await readdir(join(directory,'lender')),[]);
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('second unpaid admission pins the first confirmed height when the tip advances',async()=>{
 const {directory}=await fixture();
 try{
  const heights:(bigint|undefined)[]=[];
  await admitUnpaid(directory,session,scenario,'unpaid-transition',{verifyUnsettledAfterCutoff:async(_binding,height)=>{heights.push(height);return {...outcome,tip:heights.length===1?120n:121n};}},effects);
  assert.deepEqual(heights,[undefined,100n]);
 }finally{await rm(directory,{recursive:true,force:true});}
});
