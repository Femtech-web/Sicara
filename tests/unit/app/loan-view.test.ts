import test from 'node:test';
import assert from 'node:assert/strict';
import {loanView} from '../../../src/features/loan/model/view';
import type {FreshJourney,FreshPhase} from '../../../packages/model/fresh-journey';
import type {WalletStage} from '../../../packages/model/wallet-loan';

const tx=(c:string)=>c.repeat(64),addr=(c:string)=>`0x${c.repeat(40)}` as `0x${string}`,b32=(c:string)=>`0x${c.repeat(64)}` as `0x${string}`;
function journey(phase:FreshPhase,over:Partial<FreshJourney>={}):FreshJourney{
 return {session:'a'.repeat(32),name:'my-loan',phase,step:'Working.',depositTxid:null,returnTxid:null,pool:null,maturity:4_600_000,expiry:null,verifiedAt:null,actionsEnabled:true,roleLocalSigning:true,independentOperators:false,setup:'user-enrollment',fundingAddress:`utest1${'q'.repeat(60)}`,wallet:{address:addr('b'),lender:addr('c'),action:null,loan:null},...over};
}
const withAction=(stage:WalletStage,over:Partial<FreshJourney>={},pendingHash?:`0x${string}`)=>journey('wallet-action',{...over,wallet:{address:addr('b'),lender:addr('c'),loan:null,action:{stage,pool:addr('d'),token:addr('e'),loanId:b32('1'),offerId:b32('2'),...(pendingHash?{pendingHash}:{})}}});
const phases:FreshPhase[]=['fund-wallet','funding-pending','deposit','deposit-pending','ready','borrowed','repaid','settlement-pending','settled','return-pending','returned','complete','blocked','verification-pending','default-waiting','default-sent','defaulted','claim-sent','claimed','recovery-sent','refund-sent'];

test('every state has exactly one current step, plain words and no stray action',()=>{
 for(const phase of phases){
  const v=loanView(journey(phase,phase==='verification-pending'?{verification:{resume:'borrow'}}:{}),0);
  assert.ok(v.current.body.length>10,`${phase} explains itself`);
  assert.equal(v.steps.filter(s=>s.state==='current').length,v.done?0:1,`${phase} has one current step`);
  assert.ok(v.steps.every(s=>!/[a-z]-[a-z]/.test(s.title)),'no internal names in titles');
  if(v.poll)assert.ok(['refresh','confirm-return','retry-verification'].includes(v.poll),`${phase} only polls actions safe to repeat`);
 }
});

test('the timeline follows the repaid path, or switches to the unpaid one',()=>{
 assert.deepEqual(loanView(journey('borrowed'),0).steps.map(s=>s.id),['fund','deposit','setup','borrow','repay','return','lender']);
 assert.deepEqual(loanView(journey('defaulted'),0).steps.map(s=>s.id),['fund','deposit','setup','borrow','repay','default','claim']);
 const borrowed=loanView(journey('borrowed'),0).steps;
 assert.deepEqual(borrowed.map(s=>s.state),['done','done','done','done','current','upcoming','upcoming']);
 assert.ok(loanView(journey('complete',{returnTxid:tx('a'),pool:addr('d'),verifiedAt:1}),0).steps.every(s=>s.state==='done'));
 assert.ok(loanView(journey('claimed',{claimTxid:tx('c')}),0).done);
 assert.equal(loanView(journey('defaulted'),0).steps.find(s=>s.id==='repay')?.state,'missed','a repayment that never happened is not shown as done');
});

test('each step offers the action the local client expects for that state',()=>{
 const expect:[FreshPhase,string][]=[['fund-wallet','fund-wallet'],['deposit','deposit'],['ready','borrow'],['blocked','resume-borrow'],['borrowed','repay'],['repaid','settle'],['settled','return'],['returned','withdraw'],['default-waiting','run-default'],['defaulted','claim-escrow'],['recovery-sent','recover-paid']];
 for(const [phase,action] of expect)assert.equal(loanView(journey(phase),0).primary?.action,action,phase);
 for(const phase of ['funding-pending','deposit-pending','settlement-pending','return-pending','complete','claimed'] as FreshPhase[])assert.equal(loanView(journey(phase),0).primary,undefined,`${phase} waits rather than offering a button`);
 assert.equal(loanView(journey('ready'),0).primary?.label,'Set up the loan');
 assert.equal(loanView(journey('ready',{pool:addr('d')}),0).primary?.label,'Lock collateral');
});

test('an overdue loan offers the default, and only after the deadline',()=>{
 const deadlines={repayBy:1000,settleBy:1600},j=journey('borrowed',{wallet:{address:addr('b'),lender:addr('c'),action:null,loan:null,deadlines}});
 assert.equal(loanView(j,1500).secondary.length,0);
 const late=loanView(j,1600);assert.equal(late.secondary[0].action,'run-default');assert.equal(late.status.label,'Overdue');
 const repayStep=withAction('repay');repayStep.wallet!.deadlines=deadlines;
 assert.equal(loanView(repayStep,1500).secondary.length,0);
 assert.equal(loanView(repayStep,1600).secondary[0]?.action,'run-default','an overdue repay step offers it too');
});

test('approvals, wallet steps and retirements say who has to act',()=>{
 const approval=loanView(journey('awaiting-approval',{approval:{purpose:'default',id:'f'.repeat(32)}}),0);
 assert.equal(approval.approval?.command,'pnpm private:run approve my-loan default');assert.equal(approval.current.id,'setup');
 assert.equal(loanView(journey('awaiting-approval',{approval:{purpose:'deposit',id:tx('f')}}),0).current.id,'deposit');
 assert.equal(loanView(withAction('register'),0).wallet,'action');
 assert.equal(loanView(withAction('lender-supply'),0).secondary[0].action,'reconcile-preparation');
 assert.equal(loanView(withAction('borrow',{},b32('9')),0).status.label,'Confirming on Sepolia');
 assert.equal(loanView(withAction('lender-withdraw'),0).current.id,'setup','an unused offer is taken back during setup');
 assert.equal(loanView(withAction('lender-withdraw',{returnTxid:tx('a')}),0).current.id,'lender');
 assert.equal(loanView(withAction('lender-withdraw',{claimTxid:tx('c')}),0).current.id,'claim');
 assert.equal(loanView(journey('ready',{wallet:{address:addr('b'),lender:null,action:null,loan:null}}),0).wallet,'bind','both wallets connect before the loan starts');
 assert.equal(loanView(journey('verification-pending',{verification:{resume:'return'}}),0).current.id,'return');
 // Waiting for Zcash data retries by itself, and the button stays for anyone who doesn't want to wait.
 const waiting=loanView(journey('verification-pending',{verification:{resume:'borrow'}}),0);
 assert.equal(waiting.poll,'retry-verification');assert.equal(waiting.primary?.action,'retry-verification');
});
