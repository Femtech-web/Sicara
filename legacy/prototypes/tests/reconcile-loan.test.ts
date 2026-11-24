import test from 'node:test';
import assert from 'node:assert/strict';
import type {Hex} from 'viem';
import type {ChainObservation,IsolatedLock} from '../../../packages/verification/isolated-release';
import type {CommonSettlementBinding,ConfirmedSettlement} from '../../../packages/verification/lock-settlement';
import {reconcileRepaidLoan} from '../isolated/reconcile-loan';

const h=(n:number)=>`0x${n.toString(16).padStart(64,'0')}` as Hex;
const now=1_790_000_000_000;
const binding:CommonSettlementBinding={pool:`0x${'11'.repeat(20)}`,runtimeCodeHash:h(1),loanId:h(2),borrower:`0x${'22'.repeat(20)}`,claim:h(3),custodyKey:h(4),policy:h(5),registrationTx:h(6),registrationBlockHash:h(7),settlementTx:h(8),repaymentCutoff:now/1000-100,settlementCutoff:now/1000+500};
const {settlementTx,...settlement}=binding;
void settlementTx;
const lock:IsolatedLock={version:1,custodyKey:binding.custodyKey.slice(2),nullifier:h(9).slice(2),defaultDigest:h(10).slice(2),lenderOutpointHash:h(11).slice(2),settlement,
 schedule:{maturityHeight:1200,releaseExpiryHeight:1180,releaseConfirmations:10,releaseAdmissionBuffer:20,repaymentCutoff:binding.repaymentCutoff,settlementCutoff:binding.settlementCutoff}};
const observation:ChainObservation={kind:'trusted-single-server-test-only',network:'zcash-testnet',pool:'ironwood',height:1091,tipHeight:1100,blockHash:h(12).slice(2),root:h(13).slice(2),observedAt:now,sources:['https://testnet.zec.rocks:443'],quorum:1};
const confirmed:ConfirmedSettlement={kind:'verified-common-ceiling-settlement',binding,settlementBlock:100n,settlementBlockHash:h(14),tip:120n};
const verify=async()=>confirmed;
const run=(l=lock,o=observation,b=binding,clock=()=>now)=>reconcileRepaidLoan(l,b,verify,async()=>o,'trusted-single-server-test-only',clock);

test('repaid loan with an open window is diagnostic only, never signing authority',async()=>{
 const r=await run();
 assert.equal(r.state,'direct-release-window-open');
 assert.equal(r.signingEnabled,false);
 assert.equal(r.broadcastEnabled,false);
 assert.equal(r.publicDepositsEnabled,false);
 assert.equal(r.collateralSpendStatus,'not-checked');
});
test('repaid collateral past maturity requires recovery, not lender default',async()=>{
 const r=await run(lock,{...observation,height:1291,tipHeight:1300});
 assert.equal(r.state,'missed-release-requires-escrow-recovery');
 assert.equal(r.repaymentVerified,true);
 assert.equal(r.defaultMatured,true);
 assert.equal(r.escrowRecoveryVerified,false);
});
test('either the height safety buffer or settlement clock can close direct return',async()=>{
 assert.equal((await run(lock,{...observation,height:1151,tipHeight:1160})).state,'missed-release-requires-escrow-recovery');
 const later=binding.settlementCutoff*1000;
 assert.equal((await run(lock,{...observation,observedAt:later},binding,()=>later)).state,'missed-release-requires-escrow-recovery');
});
test('chain state is observed again after settlement verification',async()=>{
 let reads=0;
 const r=await reconcileRepaidLoan(lock,binding,verify,async()=>++reads===1?observation:{...observation,height:1291,tipHeight:1300},'trusted-single-server-test-only',()=>now);
 assert.equal(reads,2);
 assert.equal(r.state,'missed-release-requires-escrow-recovery');
});
test('stale, unapproved and offline observations cannot select a recovery route',async()=>{
 await assert.rejects(run(lock,{...observation,observedAt:now-30_001}),/observation/);
 await assert.rejects(run(lock,{...observation,sources:['https://unapproved.invalid']}),/Unpinned/);
 await assert.rejects(reconcileRepaidLoan(lock,binding,verify,async()=>{throw new Error('offline');},'trusted-single-server-test-only',()=>now),/offline/);
 await assert.rejects(reconcileRepaidLoan(lock,binding,verify,async()=>observation,'independent-quorum',()=>now),/observation/);
});
test('changed bindings, unverified repayment and reorg failures stop reconciliation',async()=>{
 await assert.rejects(run({...lock,custodyKey:h(99).slice(2)}),/binding/);
 await assert.rejects(run(lock,observation,{...binding,loanId:h(99)}),/binding/);
 await assert.rejects(reconcileRepaidLoan(lock,binding,async()=>({...confirmed,binding:{...binding,settlementTx:h(99)}}),async()=>observation,'trusted-single-server-test-only',()=>now),/binding/);
 await assert.rejects(reconcileRepaidLoan(lock,binding,async()=>{throw new Error('Reorganized settlement');},async()=>observation,'trusted-single-server-test-only',()=>now),/Reorganized/);
});
