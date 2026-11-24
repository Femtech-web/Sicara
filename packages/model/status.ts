import {parseLiveLoan,type LiveLoan} from './live-loan';
import {parseFreshJourney,type FreshJourney} from './fresh-journey';
export type ServiceState='online'|'offline';
export type ClientStatus={version:1;mode:'offline-fixture'|'testnet-paid-return'|'isolated-live-recovery'|'isolated-live-loan';services:{client:ServiceState;cosigner:ServiceState;lender:ServiceState};check:{state:'idle'|'running'|'passed'|'failed';stage:string;txid?:string};liveDepositsEnabled:false;independentOperators:false;loan:LiveLoan|null;journey?:FreshJourney};
function record(value:unknown):value is Record<string,unknown>{return !!value&&typeof value==='object'&&!Array.isArray(value);}
export function parseClientStatus(value:unknown):ClientStatus{
 if(!record(value)||Object.keys(value).sort().join(',')!==['version','mode','services','check','liveDepositsEnabled','independentOperators','loan',...(value.mode==='isolated-live-loan'?['journey']:[])].sort().join(',')||value.version!==1||!['offline-fixture','testnet-paid-return','isolated-live-recovery','isolated-live-loan'].includes(String(value.mode))||value.liveDepositsEnabled!==false||value.independentOperators!==false)throw new Error('Unrecognized private client status');
 if(value.mode==='isolated-live-loan')parseFreshJourney(value.journey);
 if(value.mode==='isolated-live-recovery')parseLiveLoan(value.loan);else if(value.loan!==null)throw new Error('Unexpected live loan');
 if(!record(value.services)||Object.keys(value.services).sort().join(',')!=='client,cosigner,lender'||!Object.values(value.services).every(v=>v==='online'||v==='offline'))throw new Error('Invalid service status');
 if(!record(value.check)||Object.keys(value.check).some(k=>!['state','stage','txid'].includes(k))||!['idle','running','passed','failed'].includes(String(value.check.state))||typeof value.check.stage!=='string'||value.check.stage.length>200||/keyPackage|spendingKey|fvk|privateKey/i.test(value.check.stage)||value.check.txid!==undefined&&(typeof value.check.txid!=='string'||!/^[a-f0-9]{64}$/.test(value.check.txid)))throw new Error('Invalid private signing status');
 return value as ClientStatus;
}
export const journey=[
 {id:'deposit',title:'Deposit ZEC',description:'Your private client prepares the collateral lock. A connected wallet or a payment QR alone does not complete this step.'},
 {id:'borrow',title:'Borrow tokens',description:'Once collateral is confirmed and approved, choose your confidential-token loan and confirm it in your Sepolia wallet.'},
 {id:'repay',title:'Repay your loan',description:'Repay the principal and interest in confidential tokens. Wait for confirmation before requesting your ZEC back.'},
 {id:'return',title:'Receive your ZEC',description:'The signing services check repayment and approve the shielded return. Your private client verifies the payment reached you.'},
 {id:'recovery',title:'Recover a delayed return',description:'A delayed return does not make repaid collateral the lender’s property. Recovery checks the loan outcome before deciding who is entitled to receive it.'},
] as const;
