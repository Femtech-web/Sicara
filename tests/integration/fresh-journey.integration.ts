import test from 'node:test';
import assert from 'node:assert/strict';
import {freshServer} from '../../packages/loan/fresh-http';
import {listen,close} from '../../packages/shared/http';
import type {FreshJourney} from '../../packages/model/fresh-journey';
test('fresh journey API pins the session, denies private payloads, serializes operations and fails safely',async()=>{
 const origin='http://127.0.0.1:3000';const journey:FreshJourney={session:'12'.repeat(16),name:'fresh-test',phase:'fund-wallet',step:'Ready',depositTxid:null,returnTxid:null,pool:null,maturity:null,expiry:null,verifiedAt:null,actionsEnabled:true,roleLocalSigning:true,independentOperators:false};
 let calls=0,fail=false;let done:()=>void=()=>{};
 const http=freshServer(origin,{snapshot:()=>journey,run:async()=>{calls++;if(fail)throw new Error('Private details');await new Promise<void>(resolve=>{done=resolve;});}});const url=await listen(http.server);
 const valid={session:journey.session,action:'fund-wallet',confirmation:'ISOLATED_TESTNET_LOAN'};
 const send=(body:unknown)=>fetch(url+'/journey/action',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify(body)});
 try{
  assert.equal((await fetch(url+'/status',{headers:{Origin:'https://evil.example'}})).status,403);
  for(const changed of [{session:'34'.repeat(16)},{action:'send-to-arbitrary-address'},{fvk:'secret'},{confirmation:'yes'}])assert.equal((await send({...valid,...changed})).status,400);
  assert.equal(calls,0);assert.equal((await send(valid)).status,202);assert.equal((await send(valid)).status,409);done();await new Promise<void>(resolve=>setImmediate(resolve));
  journey.actionsEnabled=false;assert.equal((await send(valid)).status,403);assert.equal(calls,1);
  fail=true;assert.equal((await send({...valid,action:'refresh'})).status,202);const status=await (await fetch(url+'/status',{headers:{Origin:origin}})).json();assert.equal(status.check.state,'failed');assert.equal(JSON.stringify(status).includes('Private details'),false);assert.equal(status.services.cosigner,'offline');
 }finally{done();await close(http.server);await http.drain();}
});
