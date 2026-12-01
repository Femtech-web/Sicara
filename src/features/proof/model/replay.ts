/** Rebuilds what the borrower's screen showed at each recorded moment of a funded run, through the same view the live app uses. */
import {freshPhases,type FreshJourney,type FreshPhase} from '@sicara/model/fresh-journey';
import {walletStages,type WalletStage} from '@sicara/model/wallet-loan';
import {explorer,outcomeOf,sepoliaLabels,zcashLabels,type Hash,type LoanRecord} from '@sicara/model/public-evidence';
import {loanView,type LoanView} from '@/features/loan/model/view';

type StateEvent={at:number;kind:'state';phase:FreshPhase;stage:WalletStage|null;step:string};
export type ReplayEvent=StateEvent|{at:number;kind:'resumed'}|{at:number;kind:'funded';txid:string};
export type Replay={scenario:string;loan:string;events:ReplayEvent[]};

export function parseReplay(value:unknown):Replay{
 const r=value as Replay,phase=(v:unknown)=>(freshPhases as readonly unknown[]).includes(v),stage=(v:unknown)=>v===null||(walletStages as readonly unknown[]).includes(v);
 const ok=!!r&&/^[a-z0-9-]{1,32}$/.test(r.scenario)&&/^[a-f0-9]{32}$/.test(r.loan)&&Array.isArray(r.events)&&r.events.some(e=>e.kind==='state')&&r.events.every(e=>Number.isSafeInteger(e.at)&&(
  e.kind==='resumed'||e.kind==='funded'&&/^[a-f0-9]{64}$/.test(e.txid)||e.kind==='state'&&phase(e.phase)&&stage(e.stage)&&typeof e.step==='string'&&e.step.length<=160));
 if(!ok)throw new Error('Invalid replay');
 return r;
}

export type Actor='you'|'lender'|'signers'|'operator'|'chain'|'client';
export const actorLabels:Record<Actor,string>={you:'You',lender:'Your lender',signers:'The signers',operator:'The market operator',chain:'Waiting on the chain',client:'Your client'};
export type FrameTx={label:string;chain:'Zcash'|'Sepolia';href:string};
export type Frame={at:number;view:LoanView;journey:FreshJourney;actor:Actor;txs:FrameTx[];resumed:boolean};

const confirming='Confirming your transaction on Sepolia.';
const retired=/unused lender offer was withdrawn|unused market was retired/;
const stageTx:Record<WalletStage,string>={'lender-permission':'lenderPermission','lender-supply':'supply',register:'register',borrow:'borrow','repay-permission':'borrowerPermission',repay:'repay','request-settlement':'requestSettlement',settle:'finalizeSettlement','lender-withdraw':'withdrawPrincipalAndInterest'};
const zero=(bytes:number)=>`0x${'0'.repeat(bytes*2)}` as Hash;

function actorOf(e:StateEvent):Actor{
 if(e.phase==='awaiting-approval')return 'you';
 if(e.phase==='wallet-action'&&e.stage)return e.stage.startsWith('lender-')?'lender':'you';
 if(/signers|Separate roles|co-signer/i.test(e.step))return 'signers';
 if(/Deploying|prepare-offer|mint-interest|resolve on Sepolia/.test(e.step))return 'operator';
 if(/[Ww]aiting for|confirmations/.test(e.step))return 'chain';
 return 'client';
}

export function replayFrames(replay:Replay,rec:LoanRecord){
 const s=rec.sepolia,t=s.transactions,z=rec.zcash,frames:Frame[]=[],states:StateEvent[]=[];
 let pool:Hash|null=null,maturity:number|null=null,deposit:string|null=null,returned:string|null=null,claim:string|undefined,refund:string|undefined;
 let borrowed=false,settled=false,recovery=false,resumed=false,withdrawals=0;
 for(const e of replay.events){
  if(e.kind==='resumed'){resumed=true;continue;}
  if(e.kind==='funded')continue;
  if(e.phase==='deposit-pending')deposit=z.depositTxid;
  if(e.step.startsWith('Confirming prepare-offer')||e.phase==='wallet-action'&&e.stage?.startsWith('lender-'))pool=s.pool;
  if(e.step.startsWith('Separate roles are verifying and signing'))maturity=z.maturityHeight;
  if(retired.test(e.step)){pool=null;maturity=null;}
  if(e.stage==='lender-withdraw'&&e.step===confirming)withdrawals++;
  if(e.phase==='borrowed')borrowed=true;
  if(e.phase==='settled')settled=true;
  if(e.phase==='recovery-sent')recovery=true;
  if(e.phase==='return-pending')returned=z.returnTxid;
  if(e.phase==='claim-sent')claim=z.claimTxid??undefined;
  if(e.phase==='refund-sent')refund=z.refundTxid??undefined;
  const purpose=!deposit?'deposit':recovery?'refund':!borrowed?'default':'return';
  const journey:FreshJourney={session:replay.loan,name:`acc-${replay.scenario}-client`,phase:e.phase,step:e.step,depositTxid:deposit,returnTxid:returned,pool,maturity,expiry:null,verifiedAt:e.phase==='complete'?e.at:null,
   actionsEnabled:false,roleLocalSigning:true,independentOperators:false,setup:'user-enrollment',...claim?{claimTxid:claim}:{},...refund?{refundTxid:refund}:{},
   ...e.phase==='awaiting-approval'?{approval:{purpose,id:'0'.repeat(purpose==='deposit'?64:32)}}:{},
   ...e.phase==='verification-pending'?{verification:{resume:settled?'return':'borrow'}}:{},
   wallet:{address:rec.wallets.borrower,lender:rec.wallets.lender,loan:null,
    action:e.phase==='wallet-action'&&e.stage?{stage:e.stage,pool:pool??s.pool,token:zero(20),loanId:zero(32),offerId:zero(32),...e.step===confirming?{pendingHash:zero(32)}:{}}:null,
    ...pool?{deadlines:{repayBy:s.repaymentCutoff,settleBy:s.settlementCutoff}}:{}}};
  frames.push({at:e.at,view:loanView(journey,e.at),journey,actor:actorOf(e),txs:[],resumed});
  states.push(e);resumed=false;
 }
 const first=(test:(e:StateEvent)=>boolean)=>states.findIndex(test),last=(test:(e:StateEvent)=>boolean)=>states.findLastIndex(test);
 const add=(at:number,label:string,chain:FrameTx['chain'],href:string)=>{if(at>=0)frames[at].txs.push({label,chain,href});};
 const funded=replay.events.find(e=>e.kind==='funded');
 if(funded?.kind==='funded')add(first(e=>e.phase==='deposit'),'Test ZEC reaches your loan wallet','Zcash',explorer.zcashTx(funded.txid));
 add(first(e=>e.phase==='deposit-pending'),zcashLabels.deposit,'Zcash',explorer.zcashTx(z.depositTxid));
 // Only the final attempt's Sepolia transactions are recorded, so each goes to the last moment it fits.
 add(last(e=>e.step.startsWith('Deploying the isolated')),'The loan market is deployed','Sepolia',explorer.sepoliaTx(s.deploymentTx));
 if(t.mintLenderTestTokens)add(last(e=>e.stage==='lender-permission'&&e.step!==confirming),sepoliaLabels.mintLenderTestTokens,'Sepolia',explorer.sepoliaTx(t.mintLenderTestTokens));
 for(const [stage,key] of Object.entries(stageTx))if(t[key])add(last(e=>e.phase==='wallet-action'&&e.stage===stage&&e.step===confirming),sepoliaLabels[key],'Sepolia',explorer.sepoliaTx(t[key]));
 if(t.mintInterestTestTokens)add(last(e=>e.step.startsWith('Confirming mint-interest')),sepoliaLabels.mintInterestTestTokens,'Sepolia',explorer.sepoliaTx(t.mintInterestTestTokens));
 for(const key of ['requestResolution','finalizeResolution'])if(t[key])add(last(e=>e.step.startsWith('Confirming resolve')),sepoliaLabels[key],'Sepolia',explorer.sepoliaTx(t[key]));
 if(outcomeOf(rec)!=='repaid')add(first(e=>e.phase==='default-sent'||e.phase==='recovery-sent'),zcashLabels.default,'Zcash',explorer.zcashTx(z.defaultTxid));
 if(z.returnTxid)add(first(e=>e.phase==='return-pending'),zcashLabels.return,'Zcash',explorer.zcashTx(z.returnTxid));
 if(z.claimTxid)add(first(e=>e.phase==='claim-sent'),zcashLabels.claim,'Zcash',explorer.zcashTx(z.claimTxid));
 if(z.refundTxid)add(first(e=>e.phase==='refund-sent'),zcashLabels.refund,'Zcash',explorer.zcashTx(z.refundTxid));
 // Every withdrawal but the last took back an offer from an attempt that never lent.
 return {frames,unusedOffers:Math.max(0,withdrawals-1)};
}

const stepKey=(f:Frame)=>`${f.view.current.id}:${f.view.done}`;
/** The next moment the screen moves to a different step, for skipping through long waits. */
export function nextStep(frames:Frame[],from:number){
 const i=frames.findIndex((f,k)=>k>from&&stepKey(f)!==stepKey(frames[from]));
 return i<0?frames.length-1:i;
}
/** The start of this step, or of the one before when already at its start. */
export function previousStep(frames:Frame[],from:number){
 const start=(i:number)=>{while(i>0&&stepKey(frames[i-1])===stepKey(frames[i]))i--;return i;};
 const here=start(from);
 return here<from||here===0?here:start(here-1);
}
export function elapsed(seconds:number){
 if(seconds<60)return `${Math.round(seconds)} s`;
 const m=Math.round(seconds/60),h=Math.floor(m/60);
 return h?`${h} h ${m%60} min`:`${m} min`;
}
