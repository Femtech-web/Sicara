import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {decodeFunctionData,encodeAbiParameters,encodeEventTopics,encodeFunctionResult,parseAbi} from 'viem';
import {loanChecks,merkleBranch,merkleRoot,parseInclusions,parseLoanRecord,relayCheck,runCheck,type ChainReader,type Hash,type Inclusion,type LoanRecord,type Receipt} from '../../../packages/model/public-evidence';
import {zcashTestnetNetworkId} from '../../../packages/model/seam';

const results=join(import.meta.dirname,'../../../docs/results/2026-11-05');
const record=(name:string)=>parseLoanRecord(JSON.parse(readFileSync(join(results,`acceptance-${name}.json`),'utf8')));
const proofs=parseInclusions(JSON.parse(readFileSync(join(results,'zcash-proofs.json'),'utf8')));
const poolAbi=parseAbi(['function interestBps() view returns (uint16)','function maximumPrincipal() view returns (uint64)','function repaymentCutoff() view returns (uint64)','function settlementCutoff() view returns (uint64)','event LoanResolved(bytes32 indexed loanId,bool debtFree)','event LoanSettled(bytes32 indexed loanId)']);

test('a Zcash Merkle path reproduces the root Seam’s relay holds for that block',()=>{
 const deposit=proofs.find(p=>p.txid.startsWith('a170b3'))!;
 // Block 4,585,716's root, as the relay's headerOf returns it on Base Sepolia.
 assert.equal(merkleRoot(deposit),'40448fae776aa87e1c5c996fcad104a4c58825f3c6c2e5cec5842083a2a85e11');
 assert.deepEqual(merkleBranch([deposit.branch[0],deposit.txid],1),deposit.branch);
 const ids=['11','22','33','44','55'].map(c=>c.repeat(32)),root=merkleRoot({txid:ids[0],index:0,branch:merkleBranch(ids,0)});
 for(const [i,id] of ids.entries())assert.equal(merkleRoot({txid:id,index:i,branch:merkleBranch(ids,i)}),root,`leaf ${i} of an odd tree`);
 assert.notEqual(merkleRoot({txid:ids[1],index:0,branch:merkleBranch(ids,1)}),root,'a leaf claimed at the wrong position');
});

type Change={receipt?:(hash:Hash,r:Receipt)=>Receipt|null;root?:(p:Inclusion)=>string;result?:'settled'|'owed';offline?:boolean};
/** A chain that agrees with the record, apart from what a test changes. */
function chain(rec:LoanRecord,change:Change={}):ChainReader{
 const s=rec.sepolia,finalize=s.transactions.finalizeSettlement??s.transactions.finalizeResolution,loanId=`0x${'ab'.repeat(32)}` as Hash;
 const result=change.result??(s.transactions.finalizeResolution?'owed':'settled');
 const log=result==='owed'
  ?{address:s.pool,topics:encodeEventTopics({abi:poolAbi,eventName:'LoanResolved',args:{loanId}}) as Hash[],data:encodeAbiParameters([{type:'bool'}],[false])}
  :{address:s.pool,topics:encodeEventTopics({abi:poolAbi,eventName:'LoanSettled',args:{loanId}}) as Hash[],data:'0x' as Hash};
 const values={interestBps:200,maximumPrincipal:10_294_117n,repaymentCutoff:BigInt(s.repaymentCutoff),settlementCutoff:BigInt(s.settlementCutoff)};
 const online=()=>{if(change.offline)throw new Error('offline');};
 return {
  receipt:async hash=>{online();const r:Receipt={status:'success',contractAddress:hash===s.deploymentTx?s.pool:null,blockNumber:12_000_000,logs:hash===finalize?[log]:[]};return change.receipt?change.receipt(hash,r):r;},
  code:async()=>{online();return '0x6080';},
  call:async(_,data)=>{online();const {functionName}=decodeFunctionData({abi:poolAbi,data});return encodeFunctionResult({abi:poolAbi,functionName,result:values[functionName] as never});},
  relayNetwork:async()=>{online();return zcashTestnetNetworkId;},
  relayTip:async()=>({height:4_660_000,block:'aa'.repeat(32)}),
  relayHeader:async block=>{
   online();const p=proofs.find(x=>x.block===block);
   if(p)return {known:true,height:p.height,time:0,merkleRoot:change.root?change.root(p):merkleRoot(p),inBestChain:true,confirmations:70_000};
   return {known:true,height:block===rec.anchorEvidence.evidenceBlock?rec.anchorEvidence.evidenceHeight:4_660_000,time:Date.now()/1000,merkleRoot:'00'.repeat(32),inBestChain:true,confirmations:70_000};
  },
 };
}
const run=async(rec:LoanRecord,reader:ChainReader)=>Object.fromEntries(await Promise.all(loanChecks(rec,proofs).map(async c=>[c.id.split(':')[1],await runCheck(c,reader)] as const)));

test('every recorded loan passes against a chain that agrees with it',async()=>{
 for(const name of ['normal','default','backup','max']){
  const rec=record(name),out=await run(rec,chain(rec));
  assert.deepEqual(Object.entries(out).filter(([,r])=>r.state!=='pass').map(([id])=>id),[],name);
 }
 assert.equal((await runCheck(relayCheck,chain(record('normal')))).state,'pass');
});

test('a chain that differs fails the claim it touches',async()=>{
 const normal=record('normal'),unpaid=record('default');
 assert.match((await run(normal,chain(normal,{root:()=>'ff'.repeat(32)}))).deposit.detail,/Merkle path/);
 assert.match((await run(normal,chain(normal,{receipt:(h,r)=>h===normal.sepolia.transactions.repay?{...r,status:'reverted'}:r}))).transactions.detail,/The borrower repays/);
 assert.equal((await run(normal,chain(normal,{result:'owed'}))).outcome.state,'fail');
 assert.equal((await run(unpaid,chain(unpaid,{result:'settled'}))).outcome.state,'fail');
 const early={...unpaid,zcash:{...unpaid.zcash,maturityHeight:proofs.find(p=>p.txid===unpaid.zcash.defaultTxid)!.height+1}};
 assert.match((await run(early,chain(early))).default.detail,/before its time lock/);
});

test('a source that can’t answer is never counted as a pass',async()=>{
 const normal=record('normal');
 assert.equal((await run(normal,chain(normal,{receipt:()=>null}))).market.state,'unavailable');
 assert.ok(Object.values(await run(normal,chain(normal,{offline:true}))).every(r=>r.state==='unavailable'));
});

test('records with an impossible outcome or a malformed proof are refused',()=>{
 const normal=record('normal');
 assert.throws(()=>parseLoanRecord({...normal,zcash:{...normal.zcash,claimTxid:'c'.repeat(64)}}),/Invalid loan record/);
 assert.throws(()=>parseInclusions([{...proofs[0],index:2**proofs[0].branch.length}]),/Invalid inclusion/);
});
