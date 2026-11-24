import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {encodeAbiParameters,encodeFunctionData,HttpRequestError,keccak256,TransactionReceiptNotFoundError} from 'viem';
import {commonSettlementAbi} from '../../../packages/verification/lock-settlement';
import {admitRole,assertCanonicalSettlement} from '../../../packages/signing/role-admission';
import {heightBefore} from '../../../packages/verification/anchor-evidence';
import {admitEscrowRole} from '../../../packages/signing/escrow-admission';
import {rpcOutage,VerificationUnavailable} from '../../../packages/verification/chain-verification';
test('post-anchor admission retains the original immutable settlement block and twelve confirmations',()=>{
 const h=`0x${'11'.repeat(32)}`;assert.doesNotThrow(()=>assertCanonicalSettlement(100n,h,h,111n));assert.doesNotThrow(()=>assertCanonicalSettlement(100n,h,h,112n));assert.throws(()=>assertCanonicalSettlement(100n,h,`0x${'22'.repeat(32)}`,112n));assert.throws(()=>assertCanonicalSettlement(100n,h,h,110n));assert.throws(()=>assertCanonicalSettlement(100n,h,null,112n));
});
test('a signer finds its own enrollment height from block times',async()=>{
 let calls=0;const rpc=async(method:string,params:unknown[])=>{calls++;return method==='getblockhash'?params[0]:{time:1000+Number(params[0])*25};};
 const signal=AbortSignal.timeout(1000);
 assert.equal(await heightBefore(1000+40*25+1,100,signal,{rpc}),40);
 const used=calls;assert.equal(await heightBefore(1000+40*25+1,100,signal,{rpc}),40);assert.equal(calls,used,'retries do not repeat the lookup');
});
test('a failing or lagging RPC means wait, and anything else stays a refusal',()=>{
 assert.equal(rpcOutage(new HttpRequestError({url:'http://x',body:{}})),true);
 assert.equal(rpcOutage(new TransactionReceiptNotFoundError({hash:`0x${'a'.repeat(64)}`})),true);
 assert.equal(rpcOutage(new Error('Default market code changed')),false);
});
test('a default signer takes the minimum from the chain, not from the job',async()=>{
 const home=await mkdtemp(join(tmpdir(),'role-admission-'));await mkdir(join(home,'jobs'));await mkdir(join(home,'policies'));
 const hex=(c:string)=>c.repeat(64),pool=`0x${'a'.repeat(40)}`,code='0x6001',id='a'.repeat(32);
 let onChain=21_000_000n,reads=0,visible=true,failing=false;
 const answers=()=>({repaymentCutoff:100n,settlementCutoff:200n,minimumCollateralZats:onChain});
 const server=createServer(async(req,res)=>{
  let body='';for await(const b of req)body+=b;const q=JSON.parse(body);let result:unknown;reads++;
  if(failing){res.statusCode=502;return res.end('bad gateway');}
  if(q.method==='eth_chainId')result='0xaa36a7';
  else if(q.method==='eth_getCode')result=visible?code:'0x';
  else if(q.method==='eth_call')for(const[name,value]of Object.entries(answers()))if(q.params[0].data===encodeFunctionData({abi:commonSettlementAbi,functionName:name as 'repaymentCutoff'}))result=encodeAbiParameters([{type:'uint256'}],[value]);
  res.setHeader('content-type','application/json');res.end(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));
 });
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const rpc=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 const job={id,mode:'testnet-default',digest:hex('1'),anchor:hex('2'),expiry:0,nullifier:hex('3'),custodyKey:hex('4')};
 const policy={scope:'locked-default',job:id,digest:job.digest,anchor:job.anchor,expiry:0,anchorHeight:10,anchorHash:hex('5'),nullifier:job.nullifier,custodyKey:job.custodyKey,trust:'trusted-single-server-test-only',secondOperator:{evidenceHeight:12},market:{pool,loanId:`0x${'b'.repeat(64)}`,borrower:pool,runtimeCodeHash:keccak256(code),repaymentCutoff:100,settlementCutoff:200}};
 const admit=async(j:object,p:object)=>{await writeFile(join(home,'jobs',`${id}.json`),JSON.stringify(j));await writeFile(join(home,'policies',`${id}.json`),JSON.stringify(p));return admitRole(home,id,'/nonexistent',rpc);};
 try{
  await assert.rejects(admit({...job,minimumZats:21_000_000},{...policy,secondOperator:undefined}),/Second-operator evidence required/,'a large loan cannot skip the second source');
  assert.equal(reads,0,'rejected before touching the chain');
  visible=false;
  await assert.rejects(admit(job,policy),VerificationUnavailable,'a node that has not seen the contract only means try again');
  visible=true;failing=true;
  await assert.rejects(admit(job,policy),VerificationUnavailable,'a failing RPC says nothing about the market');
  failing=false;
  await assert.rejects(admit(job,{...policy,market:{...policy.market,runtimeCodeHash:keccak256('0x6002')}}),/Default market code changed/,'different code is still refused');
  await assert.rejects(admit(job,policy),/Default minimum differs/,'a job cannot understate the minimum');
  onChain=100_000n;
  await assert.rejects(admit({...job,minimumZats:21_000_000},policy),/Default minimum differs/,'a job cannot overstate the minimum');
  onChain=21_000_000n;
  await assert.rejects(admit({...job,minimumZats:21_000_000},policy),(e:Error)=>!/Default minimum differs|Second-operator/.test(e.message),'the matching minimum passes this check');
  await writeFile(join(home,`market-${job.custodyKey}.json`),JSON.stringify({...policy.market,pool:`0x${'c'.repeat(40)}`}));
  await assert.rejects(admit({...job,minimumZats:21_000_000},policy),(e:Error)=>(e as NodeJS.ErrnoException).code!=='EEXIST','a retired market gives way before this signer freezes a default');
  await mkdir(join(home,'loan-decisions'));await writeFile(join(home,'loan-decisions',`${job.custodyKey}.default`),'{}');await writeFile(join(home,`market-${job.custodyKey}.json`),JSON.stringify({...policy.market,pool:`0x${'c'.repeat(40)}`}));
  await assert.rejects(admit({...job,minimumZats:21_000_000},policy),(e:Error)=>(e as NodeJS.ErrnoException).code==='EEXIST','a frozen default keeps its market');
 }finally{server.closeAllConnections();await new Promise(done=>server.close(done));await rm(home,{recursive:true,force:true});}
});

test('an escrow signer takes the minimum from the chain, not from the job',async()=>{
 const home=await mkdtemp(join(tmpdir(),'escrow-admission-'));await mkdir(join(home,'jobs'));await mkdir(join(home,'policies'));
 const hex=(c:string)=>c.repeat(64),pool=`0x${'a'.repeat(40)}`,id='a'.repeat(32);
 const server=createServer(async(req,res)=>{
  let body='';for await(const b of req)body+=b;const q=JSON.parse(body);
  const result=q.method==='eth_chainId'?'0xaa36a7':q.method==='eth_call'?encodeAbiParameters([{type:'uint256'}],[21_000_000n]):'0x1';
  res.setHeader('content-type','application/json');res.end(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));
 });
 await new Promise<void>(done=>server.listen(0,'127.0.0.1',done));const rpc=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 const job={id,mode:'testnet-escrow-unpaid',digest:hex('1'),nullifier:hex('2'),custodyKey:hex('3'),anchor:hex('4'),expiry:0};
 const binding={pool,custodyKey:`0x${hex('5')}`};
 const policy={version:1,job:id,mode:job.mode,trust:'mined-anchor-second-operator',digest:job.digest,nullifier:job.nullifier,escrowKey:job.custodyKey,anchor:job.anchor,anchorHeight:20,anchorHash:hex('6'),transitionTxid:hex('7'),maturity:10,escrowFvk:job.custodyKey+hex('8')+hex('9'),binding,secondOperator:{evidenceHeight:22}};
 const admit=async(j:object)=>{await writeFile(join(home,'jobs',`${id}.json`),JSON.stringify(j));return admitEscrowRole(home,id,'/nonexistent',rpc,'cosigner');};
 await writeFile(join(home,'policies',`${id}.json`),JSON.stringify(policy));await writeFile(join(home,'role.json'),JSON.stringify({role:'lender'}));
 await writeFile(join(home,'origin.json'),JSON.stringify({custodyKey:binding.custodyKey,escrowKey:job.custodyKey,transitionTxid:policy.transitionTxid,maturity:policy.maturity,market:{pool}}));
 try{
  await assert.rejects(admit(job),/Escrow minimum differs/,'a job cannot understate the escrow');
  await assert.rejects(admit({...job,minimumZats:21_000_000}),(e:Error)=>!/Escrow minimum differs/.test(e.message),'the matching minimum passes this check');
 }finally{server.closeAllConnections();await new Promise(done=>server.close(done));await rm(home,{recursive:true,force:true});}
});
