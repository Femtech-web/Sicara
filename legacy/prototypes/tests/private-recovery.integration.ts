import test from 'node:test';
import assert from 'node:assert/strict';
import {recoveryServer} from '../services/recovery-http';
import {listen,close} from '../../../packages/shared/http';
import type {LiveLoan} from '../../../packages/model/live-loan';
test('pinned recovery HTTP denies substituted sessions, unsafe origins, unconfirmed actions and duplicate requests',async()=>{
 const origin='http://127.0.0.1:3000';
 const loan:LiveLoan={session:'12'.repeat(16),scenario:'default',pool:`0x${'11'.repeat(20)}`,loanId:`0x${'11'.repeat(32)}`,phase:'unchecked',tip:null,maturity:100,transitionConfirmations:0,defaultTxid:'22'.repeat(32),claimTxid:null,verifiedAt:null,actionsEnabled:true,lenderReceiptVerified:false,borrowerSurplusVerified:false};
 let calls=0;let resume:()=>void=()=>{};let fail=false;
 const server=recoveryServer(origin,{snapshot:()=>loan,run:async()=>{calls++;if(fail)throw new Error('Private diagnostics must not leave the runner');await new Promise<void>(r=>{resume=r;});}});
 const url=await listen(server);
 const send=(data:unknown)=>fetch(url+'/loan/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(data)});
 const valid={action:'refresh',session:loan.session,confirmation:'ISOLATED_TESTNET_RECOVERY'};
 try{
  assert.equal((await fetch(url+'/status',{headers:{Origin:'https://example.org'}})).status,403);
  for(const change of [{session:'34'.repeat(16)},{confirmation:'yes'},{action:'borrow'},{fvk:'secret'}])assert.equal((await send({...valid,...change})).status,400);
  assert.equal(calls,0);
  assert.equal((await send(valid)).status,202);
  assert.equal((await send(valid)).status,409);
  const r=await (await fetch(url+'/status',{headers:{Origin:origin}})).json();assert.equal(r.check.state,'running');assert.equal(r.liveDepositsEnabled,false);
  assert.equal(calls,1);resume();
  await new Promise<void>(done=>setImmediate(done));
  loan.actionsEnabled=false;
  assert.equal((await send({...valid,action:'broadcast'})).status,403);
  assert.equal(calls,1);
  fail=true;assert.equal((await send(valid)).status,202);
  const failed=await (await fetch(url+'/status',{headers:{Origin:origin}})).json();
  assert.equal(failed.check.state,'failed');assert.equal(JSON.stringify(failed).includes('Private diagnostics'),false);
 }finally{resume();await close(server);}
});
