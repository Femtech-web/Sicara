/** Public records of the funded test loans, and checks anyone can run on them against public chains.
 * Pure: chain reads arrive through a ChainReader, so the /verify page and `make verify` run the same checks. */
import {bytesToHex,concat,decodeEventLog,decodeFunctionResult,encodeFunctionData,hexToBytes,parseAbi,sha256} from 'viem';
import {seamRelayAddress,zcashTestnetNetworkId} from './seam';

export type Hash=`0x${string}`;
export type LoanRecord={
 scenario:string;loan:string;phase:'complete'|'claimed';independentOperators:false;publicDepositsEnabled:false;
 zcash:{depositTxid:string;returnTxid:string|null;claimTxid:string|null;refundTxid:string|null;defaultTxid:string;maturityHeight:number};
 earlyDefaultRefused:{state:string;rejection:string;observedTip:number;maturityHeight:number};
 anchorEvidence:{operators:string[];height:number;root:string;evidenceHeight:number;evidenceBlock:string};
 sepolia:{pool:Hash;deploymentTx:Hash;repaymentCutoff:number;settlementCutoff:number;transactions:Record<string,Hash>};
 wallets:{borrower:Hash;lender:Hash};
};
/** Where a Zcash transaction sits: its block, and the Merkle path from it to that block's root. Display byte order. */
export type Inclusion={txid:string;block:string;height:number;index:number;branch:string[]};

const txid=/^[a-f0-9]{64}$/,evmHash=/^0x[a-fA-F0-9]{64}$/,evmAddress=/^0x[a-fA-F0-9]{40}$/;
const count=(v:unknown)=>Number.isSafeInteger(v)&&Number(v)>0;
export function parseLoanRecord(value:unknown):LoanRecord{
 const r=value as LoanRecord,z=r?.zcash,s=r?.sepolia,a=r?.anchorEvidence,e=r?.earlyDefaultRefused;
 const ok=!!z&&!!s&&!!a&&!!e&&/^[a-z0-9-]{1,32}$/.test(r.scenario)&&/^[a-f0-9]{32}$/.test(r.loan)&&['complete','claimed'].includes(r.phase)&&r.independentOperators===false&&r.publicDepositsEnabled===false
  &&txid.test(z.depositTxid)&&txid.test(z.defaultTxid)&&[z.returnTxid,z.claimTxid,z.refundTxid].every(t=>t===null||txid.test(t))&&[z.returnTxid,z.claimTxid,z.refundTxid].filter(Boolean).length===1&&count(z.maturityHeight)
  &&e.rejection==='non-final'&&count(e.observedTip)&&e.observedTip<e.maturityHeight
  &&count(a.evidenceHeight)&&txid.test(a.evidenceBlock)&&a.operators.length>=2
  &&evmAddress.test(s.pool)&&evmHash.test(s.deploymentTx)&&count(s.repaymentCutoff)&&s.settlementCutoff>s.repaymentCutoff&&Object.values(s.transactions).every(h=>evmHash.test(h))
  &&evmAddress.test(r.wallets.borrower)&&evmAddress.test(r.wallets.lender);
 if(!ok)throw new Error('Invalid loan record');
 return r;
}
export function parseInclusions(value:unknown):Inclusion[]{
 if(!Array.isArray(value)||!value.every(p=>txid.test(p?.txid)&&txid.test(p?.block)&&count(p?.height)&&Number.isSafeInteger(p?.index)&&p.index>=0&&Array.isArray(p?.branch)&&p.branch.every((h:unknown)=>txid.test(String(h)))&&p.index<2**p.branch.length))throw new Error('Invalid inclusion proofs');
 return value;
}

export type Outcome='repaid'|'unpaid'|'backup';
export const outcomeOf=(r:LoanRecord):Outcome=>r.zcash.claimTxid?'unpaid':r.zcash.refundTxid?'backup':'repaid';
export type ZcashKind='deposit'|'return'|'default'|'claim'|'refund';
export const zcashLabels:Record<ZcashKind,string>={deposit:'The collateral deposit',return:'The ZEC returned to the borrower',default:'The time-locked default',claim:'The lender’s claim',refund:'The backup refund'};
/** The Zcash transactions each outcome mined. A repaid loan’s pre-signed default was never used. */
export function zcashTransactions(r:LoanRecord):{kind:ZcashKind;txid:string}[]{
 const o=outcomeOf(r),z=r.zcash;
 return [{kind:'deposit',txid:z.depositTxid},...o==='repaid'?[{kind:'return' as const,txid:z.returnTxid!}]:[{kind:'default' as const,txid:z.defaultTxid}],
  ...o==='unpaid'?[{kind:'claim' as const,txid:z.claimTxid!}]:[],...o==='backup'?[{kind:'refund' as const,txid:z.refundTxid!}]:[]];
}

const internal=(display:string)=>hexToBytes(`0x${display}`).reverse();
const shown=(bytes:Uint8Array)=>bytesToHex(Uint8Array.from(bytes).reverse()).slice(2);
const sha256d=(b:Uint8Array)=>sha256(sha256(b,'bytes'),'bytes');
/** Zcash blocks commit to their transaction ids with Bitcoin's Merkle tree: double SHA-256, last node repeated. */
export function merkleBranch(txids:string[],index:number):string[]{
 let level=txids.map(internal),i=index;const branch:string[]=[];
 while(level.length>1){
  branch.push(shown(level[i^1]??level[i]));
  level=Array.from({length:Math.ceil(level.length/2)},(_,j)=>sha256d(concat([level[2*j],level[2*j+1]??level[2*j]])));
  i>>=1;
 }
 return branch;
}
export function merkleRoot(p:Pick<Inclusion,'txid'|'index'|'branch'>){
 let h=internal(p.txid);
 p.branch.forEach((s,k)=>{const sibling=internal(s);h=sha256d((p.index>>k)&1?concat([sibling,h]):concat([h,sibling]));});
 return shown(h);
}

export type Receipt={status:'success'|'reverted';contractAddress:Hash|null;blockNumber:number;logs:{address:Hash;topics:Hash[];data:Hash}[]};
export type RelayHeader={known:boolean;height:number;time:number;merkleRoot:string;inBestChain:boolean;confirmations:number};
/** Public reads only. Null means no source knew the answer, which never counts as a pass. */
export type ChainReader={
 receipt(hash:Hash):Promise<Receipt|null>;
 code(address:Hash):Promise<Hash>;
 call(to:Hash,data:Hash):Promise<Hash>;
 relayHeader(block:string):Promise<RelayHeader>;
 relayTip():Promise<{height:number;block:string}>;
 relayNetwork():Promise<Hash>;
};
export class SourceUnavailable extends Error{constructor(){super('A public source didn’t answer');}}

export type CheckLink={label:string;href:string};
export type Verdict={state:'pass'|'fail';detail:string;links?:CheckLink[]};
export type CheckResult=Verdict|{state:'unavailable';detail:string};
export type Check={id:string;chain:'sepolia'|'zcash';title:string;run:(r:ChainReader)=>Promise<Verdict>};
export async function runCheck(check:Check,reader:ChainReader):Promise<CheckResult>{
 try{return await check.run(reader);}catch{return {state:'unavailable',detail:'A public source didn’t answer, so this wasn’t checked. It never counts as a pass.'};}
}

export const explorer={
 sepoliaTx:(h:string)=>`https://sepolia.etherscan.io/tx/${h}`,
 sepoliaAddress:(a:string)=>`https://sepolia.etherscan.io/address/${a}`,
 zcashTx:(t:string)=>`https://testnet.cipherscan.app/tx/${t}`,
 relay:`https://sepolia.basescan.org/address/${seamRelayAddress}#readContract`,
};
export const sepoliaLabels:Record<string,string>={
 mintLenderTestTokens:'Test cUSDC for the lender',lenderPermission:'The lender allows the market',supply:'The lender funds the loan',
 register:'The borrower registers the loan',borrow:'The borrower borrows',mintInterestTestTokens:'Test cUSDC for the interest',
 borrowerPermission:'The borrower allows repayment',repay:'The borrower repays',requestSettlement:'Request the zero-debt proof',
 finalizeSettlement:'Confirm zero debt',requestResolution:'Request the debt check',finalizeResolution:'Confirm the unpaid debt',
 withdrawPrincipalAndInterest:'The lender withdraws',
};

const poolAbi=parseAbi(['function interestBps() view returns (uint16)','function maximumPrincipal() view returns (uint64)','function repaymentCutoff() view returns (uint64)','function settlementCutoff() view returns (uint64)','event LoanResolved(bytes32 indexed loanId,bool debtFree)','event LoanSettled(bytes32 indexed loanId)']);
const n=(v:number)=>v.toLocaleString('en-US');
export const utc=(s:number)=>`${new Date(s*1000).toLocaleString('en-US',{timeZone:'UTC',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})} UTC`;
const ago=(seconds:number)=>seconds<90?'under two minutes old':seconds<5400?`${Math.round(seconds/60)} minutes old`:`${Math.round(seconds/3600)} hours old`;
async function known(r:ChainReader,hash:Hash){const x=await r.receipt(hash);if(!x)throw new SourceUnavailable();return x;}
async function read(r:ChainReader,pool:Hash,functionName:'interestBps'|'maximumPrincipal'|'repaymentCutoff'|'settlementCutoff'){
 return Number(decodeFunctionResult({abi:poolAbi,functionName,data:await r.call(pool,encodeFunctionData({abi:poolAbi,functionName}))}));
}

export const relayCheck:Check={id:'relay',chain:'zcash',title:'Seam’s relay follows Zcash testnet',run:async r=>{
 const [network,tip]=await Promise.all([r.relayNetwork(),r.relayTip()]);const header=await r.relayHeader(tip.block);
 const ok=network===zcashTestnetNetworkId&&header.known&&header.inBestChain;
 return {state:ok?'pass':'fail',detail:ok?`Its newest proof-of-work-checked header is block ${n(tip.height)}, ${ago(Date.now()/1000-header.time)}.`:'The relay follows another network or lost its own tip.',links:[{label:'Relay contract',href:explorer.relay}]};
}};

export function loanChecks(rec:LoanRecord,proofs:Inclusion[]):Check[]{
 const s=rec.sepolia,o=outcomeOf(rec),id=(name:string)=>`${rec.scenario}:${name}`;
 const finalize=s.transactions.finalizeSettlement??s.transactions.finalizeResolution;
 const zcash=zcashTransactions(rec).map(({kind,txid}):Check=>({id:id(kind),chain:'zcash',title:`${zcashLabels[kind]} is on the proof-of-work chain`,run:async r=>{
  const links=[{label:'Explorer',href:explorer.zcashTx(txid)}],p=proofs.find(x=>x.txid===txid);
  if(!p)return {state:'fail',detail:'No inclusion proof is recorded for this transaction.',links};
  const h=await r.relayHeader(p.block),early=kind==='default'&&p.height<rec.zcash.maturityHeight;
  const problem=!h.known?'Seam’s relay doesn’t hold this block.':!h.inBestChain||h.height!==p.height?'This block isn’t on the relay’s best chain at that height.':h.merkleRoot!==merkleRoot(p)?'The Merkle path doesn’t lead to this block’s root.':h.confirmations<10?'The block has fewer than ten confirmations.':early?'It was mined before its time lock opened.':null;
  return problem?{state:'fail',detail:problem,links}:{state:'pass',detail:`Its Merkle path leads to the root of block ${n(p.height)}, which Seam’s relay holds on the proof-of-work chain, ${n(h.confirmations)} blocks deep.${kind==='default'?` Mined after its time lock opened at block ${n(rec.zcash.maturityHeight)}.`:''}`,links};
 }}));
 return [
  {id:id('market'),chain:'sepolia',title:'The loan market is a contract on Sepolia',run:async r=>{
   const [code,rc]=await Promise.all([r.code(s.pool),known(r,s.deploymentTx)]);
   const ok=code!=='0x'&&rc.status==='success'&&rc.contractAddress?.toLowerCase()===s.pool.toLowerCase();
   return {state:ok?'pass':'fail',detail:ok?`Deployed in block ${n(rc.blockNumber)}.`:'The deployment doesn’t match this market.',links:[{label:'Market',href:explorer.sepoliaAddress(s.pool)},{label:'Deployment',href:explorer.sepoliaTx(s.deploymentTx)}]};
  }},
  {id:id('terms'),chain:'sepolia',title:'Its terms match the record',run:async r=>{
   const [bps,max,repay,settle]=await Promise.all([read(r,s.pool,'interestBps'),read(r,s.pool,'maximumPrincipal'),read(r,s.pool,'repaymentCutoff'),read(r,s.pool,'settlementCutoff')]);
   const ok=bps===200&&repay===s.repaymentCutoff&&settle===s.settlementCutoff;
   return {state:ok?'pass':'fail',detail:ok?`2% interest, borrowing up to ${(max/1e6).toFixed(2)} cUSDC, repayment by ${utc(repay)}.`:'The contract’s interest or deadlines differ from the record.'};
  }},
  {id:id('transactions'),chain:'sepolia',title:`All ${Object.keys(s.transactions).length} of its Sepolia transactions succeeded`,run:async r=>{
   const entries=Object.entries(s.transactions),receipts:Receipt[]=[];
   for(const [,h] of entries)receipts.push(await known(r,h));
   const failed=entries.filter((_,i)=>receipts[i].status!=='success').map(([k])=>sepoliaLabels[k]??k);
   return {state:failed.length?'fail':'pass',detail:failed.length?`Didn’t succeed: ${failed.join(', ')}.`:`From the lender’s funding to the lender’s withdrawal, blocks ${n(Math.min(...receipts.map(x=>x.blockNumber)))} to ${n(Math.max(...receipts.map(x=>x.blockNumber)))}.`,links:entries.map(([k,h])=>({label:sepoliaLabels[k]??k,href:explorer.sepoliaTx(h)}))};
  }},
  {id:id('outcome'),chain:'sepolia',title:o==='unpaid'?'Zama’s decryption network proved the debt was still owed':'Zama’s decryption network proved the debt was zero',run:async r=>{
   // A repaid loan settles only once Zama's signatures over the decrypted zero-debt bit verify; an unpaid one resolves as owed.
   const rc=await known(r,finalize);
   const events=rc.logs.filter(l=>l.address.toLowerCase()===s.pool.toLowerCase()).flatMap(l=>{try{return [decodeEventLog({abi:poolAbi,data:l.data,topics:l.topics as [Hash,...Hash[]]})];}catch{return [];}});
   const ok=rc.status==='success'&&(o==='unpaid'?events.some(e=>e.eventName==='LoanResolved'&&!e.args.debtFree):events.some(e=>e.eventName==='LoanSettled'));
   return {state:ok?'pass':'fail',detail:ok?`The market recorded the result in block ${n(rc.blockNumber)} without revealing any amount.`:'The market recorded a different result.',links:[{label:'Result',href:explorer.sepoliaTx(finalize)}]};
  }},
  {id:id('anchor'),chain:'zcash',title:'The block the signers checked the collateral against is on the proof-of-work chain',run:async r=>{
   const a=rec.anchorEvidence,h=await r.relayHeader(a.evidenceBlock),ok=h.known&&h.inBestChain&&h.height===a.evidenceHeight;
   return {state:ok?'pass':'fail',detail:ok?`Block ${n(a.evidenceHeight)}. ${a.operators.map(o=>o==='tatum'?'Tatum':o).join(' and ')} each confirmed the collateral’s Zcash root, and a transaction mined there used it.`:'Seam’s relay doesn’t hold this block on its best chain.'};
  }},
  ...zcash,
 ];
}
