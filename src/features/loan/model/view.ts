/** What the loan screen shows for each journey state. Pure, so every state has a test. */
import type {FreshAction,FreshJourney,FreshPhase} from '@sicara/model/fresh-journey';
import type {WalletStage} from '@sicara/model/wallet-loan';

export type StepId='fund'|'deposit'|'setup'|'borrow'|'repay'|'return'|'lender'|'default'|'claim';
export type StepState='done'|'missed'|'current'|'upcoming';
export type Tone='progress'|'waiting'|'attention'|'success'|'unpaid';
export type ViewAction={action:FreshAction;label:string;hint?:string};
export type LoanView={
 status:{label:string;tone:Tone};
 steps:{id:StepId;title:string;state:StepState}[];
 current:{id:StepId;title:string;body:string;wait?:string};
 primary?:ViewAction;
 /** Safe to repeat on a timer while the loan waits: it reads the chains or resumes a step already under way. Anything needing approval still stops and asks. */
 poll?:FreshAction;
 secondary:ViewAction[];
 /** A wallet step is due, or both wallets still need connecting before the next action. */
 wallet:'action'|'bind'|null;
 approval?:{purpose:string;command:string;id:string};
 done:boolean;
};

const titles:Record<StepId,string>={
 fund:'Fund your loan wallet',deposit:'Deposit your collateral',setup:'Set up with your lender',borrow:'Borrow',
 repay:'Repay',return:'Get your ZEC back',lender:'Your lender is repaid',default:'The loan defaults',claim:'Your lender takes the collateral',
};
const repaidPath:StepId[]=['fund','deposit','setup','borrow','repay','return','lender'];
const unpaidPath:StepId[]=['fund','deposit','setup','borrow','repay','default','claim'];
const unpaidPhases:FreshPhase[]=['default-waiting','default-sent','defaulted','claim-sent','claimed'];
const confirmations='About five minutes: Zcash needs ten confirmations.';

const walletCopy:Record<WalletStage,{step:StepId;body:string}>={
 'lender-permission':{step:'setup',body:'Your lender lets the loan market take their cUSDC. Switch to the lender’s wallet for this.'},
 'lender-supply':{step:'setup',body:'Your lender funds the loan. The amount is encrypted on chain.'},
 register:{step:'borrow',body:'Your collateral is locked. Approve the loan with your wallet to register it on Sepolia.'},
 borrow:{step:'borrow',body:'Choose how much to borrow, up to your limit. The amount stays encrypted on chain.'},
 'repay-permission':{step:'repay',body:'Let the loan market take your repayment.'},
 repay:{step:'repay',body:'Repay the full balance: what you borrowed plus 2%.'},
 'request-settlement':{step:'repay',body:'Ask for proof that your debt is zero. Zama’s decryption network checks it without revealing amounts.'},
 settle:{step:'repay',body:'Confirm the zero-debt proof on chain. This closes the loan on Sepolia.'},
 'lender-withdraw':{step:'lender',body:'Your lender withdraws principal plus interest. Switch to the lender’s wallet for this.'},
};

// A withdrawal before any return or claim is the lender taking back an offer that never lent.
const unused=(j:FreshJourney)=>!j.returnTxid&&!j.refundTxid&&!j.claimTxid;
function stepOf(j:FreshJourney):StepId{
 const stage=j.wallet?.action?.stage;
 switch(j.phase){
  case 'fund-wallet':case 'funding-pending':return 'fund';
  case 'deposit':case 'deposit-pending':return 'deposit';
  case 'ready':case 'blocked':return 'setup';
  case 'verification-pending':return j.verification?.resume==='return'?'return':'setup';
  case 'awaiting-approval':return j.approval?.purpose==='deposit'?'deposit':j.approval?.purpose==='default'?'setup':'return';
  case 'wallet-action':return stage==='lender-withdraw'?(j.claimTxid?'claim':unused(j)?'setup':'lender'):stage?walletCopy[stage].step:'setup';
  case 'borrowed':case 'repaid':case 'settlement-pending':return 'repay';
  case 'settled':case 'return-pending':case 'recovery-sent':case 'refund-sent':return 'return';
  case 'returned':case 'complete':return 'lender';
  case 'default-waiting':case 'default-sent':return 'default';
  case 'defaulted':case 'claim-sent':case 'claimed':return 'claim';
 }
}

const date=(seconds:number)=>new Date(seconds*1000).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});

export function loanView(j:FreshJourney,now:number):LoanView{
 const unpaid=unpaidPhases.includes(j.phase)||j.phase==='wallet-action'&&j.wallet?.action?.stage==='lender-withdraw'&&!!j.claimTxid;
 const path=unpaid?unpaidPath:repaidPath,id=stepOf(j),done=j.phase==='complete'||j.phase==='claimed',at=path.indexOf(id);
 // On the unpaid path the repayment never happened, so it is marked missed rather than done.
 const steps=path.map((step,i)=>({id:step,title:titles[step],state:(unpaid&&step==='repay'&&(done||i<at)?'missed':done||i<at?'done':i===at?'current':'upcoming') as StepState}));
 const deadlines=j.wallet?.deadlines,secondary:ViewAction[]=[];
 const retire:ViewAction={action:'reconcile-preparation',label:'Retire this attempt and start again',hint:'Only for an attempt that hasn’t locked your collateral. Nothing already signed is discarded.'};
 let body='',wait:string|undefined,primary:ViewAction|undefined,poll:FreshAction|undefined,status:LoanView['status']={label:'In progress',tone:'progress'};
 switch(j.phase){
  case 'fund-wallet':body='Send test ZEC to your loan wallet. Send a little more than the collateral, to cover fees.';primary={action:'fund-wallet',label:'Check for my payment'};break;
  case 'funding-pending':body='Your payment is on its way.';wait=confirmations;poll='refresh';status={label:'Waiting for Zcash',tone:'waiting'};break;
  case 'deposit':body='Move the collateral into the key you share with your co-signer and lender. Your computer asks you to approve it first.';primary={action:'deposit',label:'Deposit collateral'};break;
  case 'deposit-pending':body='Your collateral is on its way to the shared key.';wait=confirmations;poll='refresh';status={label:'Waiting for Zcash',tone:'waiting'};break;
  case 'ready':
   body=j.pool?'Your lender has funded the loan. Now all three of you sign a time lock, so the collateral can only move as agreed.':'Your co-signer and lender each check your collateral on their own machines. Then a loan market opens for your lender to fund.';
   primary={action:'borrow',label:j.pool?'Lock collateral':'Set up the loan'};
   if(!j.pool)wait='Usually a few minutes. Longer if your keys were made long before the deposit.';
   break;
  case 'blocked':body='This attempt stopped safely. Every transaction it saved is kept, so resuming can’t send anything twice.';primary={action:'resume-borrow',label:'Resume'};secondary.push(retire);status={label:'Needs attention',tone:'attention'};break;
  case 'verification-pending':body='Sicara is waiting for Zcash data it needs before it can continue, rather than guessing.';wait='Usually a few minutes.';primary={action:'retry-verification',label:'Try again'};poll='retry-verification';if(j.verification?.resume==='borrow')secondary.push(retire);status={label:'Waiting for a data source',tone:'waiting'};break;
  case 'awaiting-approval':body='Approve this on your computer. The website can’t approve anything for you.';primary={action:'resume-approved',label:'I’ve approved it'};status={label:'Approve on your computer',tone:'attention'};break;
  case 'wallet-action':{
   const stage=j.wallet!.action!.stage;
   body=stage!=='lender-withdraw'?walletCopy[stage].body:j.claimTxid?'Your lender withdraws any cUSDC you didn’t borrow. Switch to the lender’s wallet for this.':unused(j)?'Your lender takes back the unused offer, so you can start again. Switch to the lender’s wallet for this.':walletCopy[stage].body;
   if(j.wallet!.action!.pendingHash){wait='Waiting for Sepolia to confirm the transaction.';status={label:'Confirming on Sepolia',tone:'waiting'};}
   if(stage==='lender-permission'||stage==='lender-supply')secondary.push(retire);
   if((stage==='repay-permission'||stage==='repay')&&deadlines&&now>=deadlines.settleBy)secondary.push({action:'run-default',label:'Loan unpaid: run the default',hint:'The repayment deadline has passed.'});
   break;
  }
  case 'borrowed':
   body=deadlines?`You have the loan. Repay by ${date(deadlines.repayBy)} to get your ZEC back.`:'You have the loan. Repay it to get your ZEC back.';
   primary={action:'repay',label:'Repay'};status={label:'Borrowed',tone:'progress'};
   if(deadlines&&now>=deadlines.settleBy){secondary.push({action:'run-default',label:'Loan unpaid: run the default',hint:'The repayment deadline has passed.'});status={label:'Overdue',tone:'unpaid'};}
   break;
  case 'repaid':body='Your repayment is confirmed. Close the loan to prove the debt is zero.';primary={action:'settle',label:'Close the loan'};break;
  case 'settlement-pending':body='Your zero-debt proof is on chain.';wait='About three minutes: Sepolia needs twelve confirmations.';poll='refresh';status={label:'Confirming on Sepolia',tone:'waiting'};break;
  case 'settled':
   body='Your debt is zero. You and your co-signer now sign your ZEC back to you.';primary={action:'return',label:'Get my ZEC back'};
   secondary.push({action:'recover-paid',label:'Use the backup return instead',hint:j.maturity?`Only if the normal return can’t complete. It opens at Zcash height ${j.maturity.toLocaleString()}.`:'Only if the normal return can’t complete.'});
   break;
  case 'return-pending':body='Your ZEC is on its way back.';wait=confirmations;poll='confirm-return';status={label:'Waiting for Zcash',tone:'waiting'};secondary.push({action:'recover-paid',label:'Use the backup return instead',hint:'Only if this return never confirms.'});break;
  case 'recovery-sent':body='The backup has started: the time lock moved your collateral into escrow. Next, you and your co-signer sign the refund.';wait=confirmations;primary={action:'recover-paid',label:'Continue the backup return'};break;
  case 'refund-sent':body='Your refund is on its way.';wait=confirmations;poll='refresh';status={label:'Waiting for Zcash',tone:'waiting'};break;
  case 'returned':body='Your ZEC is back. Last, your lender withdraws principal plus interest.';primary={action:'withdraw',label:'Continue to the lender’s withdrawal'};status={label:'ZEC returned',tone:'success'};break;
  case 'complete':body='Loan complete. Your ZEC is back, and your lender has principal plus interest.';status={label:'Complete',tone:'success'};break;
  case 'default-waiting':body=j.maturity?`The loan wasn’t repaid in time. The default can run once Zcash reaches height ${j.maturity.toLocaleString()}.`:'The loan wasn’t repaid in time.';primary={action:'run-default',label:'Check again'};status={label:'Unpaid',tone:'unpaid'};break;
  case 'default-sent':body='The pre-signed default is on Zcash. It moves the minimum collateral into escrow and returns the rest to you.';wait=confirmations;poll='refresh';status={label:'Unpaid',tone:'unpaid'};break;
  case 'defaulted':body='The minimum collateral is in escrow and your surplus is back. Your lender and co-signer can now sign the claim.';primary={action:'claim-escrow',label:'Sign the lender’s claim'};status={label:'Unpaid',tone:'unpaid'};break;
  case 'claim-sent':body='Your lender’s claim is on its way.';wait=confirmations;poll='refresh';status={label:'Unpaid',tone:'unpaid'};break;
  case 'claimed':body='Your lender claimed the collateral, and the loan is closed.';status={label:'Closed after default',tone:'unpaid'};break;
 }
 const approval=j.phase==='awaiting-approval'&&j.approval?{purpose:j.approval.purpose,id:j.approval.id,command:`pnpm private:run approve ${j.name} ${j.approval.purpose}`}:undefined;
 const bind=!!j.wallet&&(!j.wallet.address||j.wallet.lender===null)&&!done;
 return {status,steps,current:{id,title:titles[id],body,wait},primary,poll,secondary,wallet:j.phase==='wallet-action'?'action':bind?'bind':null,approval,done};
}
