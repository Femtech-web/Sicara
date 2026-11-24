import test from 'node:test';
import assert from 'node:assert/strict';
import {companionServer} from '../../packages/loan/companion-http';
import {listen,close} from '../../packages/shared/http';
import type {UserOnboarding} from '../../packages/model/onboarding';
test('paired companion exposes only onboarding status, rejects cross-origin access and revokes on restart',async()=>{
 const origin='http://127.0.0.1:3000',c=companionServer(origin),url=await listen(c.server);
 const pair=(body:unknown,o=origin)=>fetch(url+'/pair',{method:'POST',headers:{Origin:o,'Content-Type':'application/json'},body:JSON.stringify(body)});
 try{
  assert.equal((await fetch(url+'/session',{headers:{Origin:origin}})).status,403);
  assert.equal((await pair({code:c.localCode},'https://evil.example')).status,403);
  assert.equal((await pair({code:c.localCode,seed:'forbidden'})).status,403);
  const p=await pair({code:c.localCode});assert.equal(p.status,200);const {token}=await p.json();
  const headers={Origin:origin,Authorization:`Bearer ${token}`};
  assert.deepEqual(await(await fetch(url+'/onboarding',{headers})).json(),{available:false});
  const s=await(await fetch(url+'/session',{headers})).json();assert.equal(s.walletReady,false);assert.equal(s.signingEnabled,false);assert.equal(s.depositsEnabled,false);assert.equal(s.scope,'local-setup');assert.equal(s.keys,'not-created');assert.equal(Object.keys(s).length,8);
  assert.equal((await pair({code:c.localCode})).status,403);
  for(const path of ['/sign','/setup','/restore','/backup','/approve'])assert.equal((await fetch(url+path,{method:'POST',headers})).status,404);
  assert.equal((await fetch(url+'/session',{headers:{...headers,Origin:'http://localhost:3000'}})).status,403);
  assert.equal((await fetch(url+'/disconnect',{method:'POST',headers})).status,200);assert.equal((await fetch(url+'/session',{headers})).status,403);
  const restarted=companionServer(origin),next=await listen(restarted.server);try{assert.equal((await fetch(next+'/session',{headers})).status,403);}finally{await close(restarted.server);}
 }finally{await close(c.server);}
});
test('user-owned onboarding is origin/session-bound and cannot be promoted to a signing API',async()=>{
 const status:UserOnboarding={version:1,mode:'user-owned',network:'zcash-testnet',keyOwnership:'locally-unlocked',backup:'verified',loan:null,enrollment:'not-selected',chainPolicy:'not-configured',chainVerified:false,independentOperatorsVerified:false,depositsEnabled:false,signingEnabled:false};
 let invalid=false;const origin='http://127.0.0.1:3000',c=companionServer(origin,async()=> 'locked',async()=>invalid?{...status,depositsEnabled:true} as unknown as UserOnboarding:status),url=await listen(c.server);
 try{
  assert.equal((await fetch(url+'/onboarding',{headers:{Origin:origin}})).status,403);
  const pair=await(await fetch(url+'/pair',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({code:c.localCode})})).json(),headers={Origin:origin,Authorization:`Bearer ${pair.token}`};
  assert.deepEqual(await(await fetch(url+'/onboarding',{headers})).json(),{available:true,status});
  assert.equal((await fetch(url+'/onboarding',{headers:{...headers,Origin:'https://evil.example'}})).status,403);
  for(const path of ['/onboarding','/approve','/deposit','/borrow','/enroll'])assert.equal((await fetch(url+path,{method:'POST',headers,body:JSON.stringify({loan:'../other',password:'never-used'})})).status,404);
  invalid=true;assert.equal((await fetch(url+'/onboarding',{headers})).status,503);
  await fetch(url+'/disconnect',{method:'POST',headers});assert.equal((await fetch(url+'/onboarding',{headers})).status,403);
 }finally{await close(c.server);}
});
