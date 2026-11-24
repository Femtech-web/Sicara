import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {participantConfig,participantRpc,assertParticipantTrust,type ParticipantConfig} from '../../../packages/participant/participant-runtime';
import {privateSave} from '../../../packages/custody/companion-vault';
const config:ParticipantConfig={version:1,loan:'ab'.repeat(16),role:'client',chainTrust:'cross-checked-trusted-rpc',mode:'witness-only',signingPort:43300,witnesses:[{purpose:'custody',owner:'cosigner',port:43301},{purpose:'custody',owner:'lender',port:43302},{purpose:'escrow',owner:'cosigner',port:43303},{purpose:'escrow',owner:'lender',port:43304}]};
test('user-owned participant configuration rejects weaker trust, missing witnesses, shared ports and caller secrets',()=>{
 assert.deepEqual(participantConfig(config),config);
 for(const change of [{chainTrust:undefined},{chainTrust:'trusted-single-server-test-only'},{role:'operator'},{password:'never accepted'},{host:'0.0.0.0'},{mode:'auto-approve'},{witnesses:config.witnesses.slice(1)},{witnesses:config.witnesses.map(w=>({...w,port:43300}))},{witnesses:config.witnesses.map(w=>({...w,owner:'client'}))},{witnesses:[config.witnesses[0],...config.witnesses.slice(0,3)]}])assert.throws(()=>participantConfig({...config,...change}));
 const copy=participantConfig(config);copy.witnesses[0].port=44000;assert.equal(config.witnesses[0].port,43301);
});
test('participant RPC configuration accepts a private read-only endpoint without exposing remote plaintext transport',()=>{
 assert.equal(participantRpc('https://rpc.example.invalid/key\n'),'https://rpc.example.invalid/key');
 assert.equal(participantRpc('http://127.0.0.1:8545'),'http://127.0.0.1:8545');
 for(const url of ['http://rpc.example.invalid','https://user:password@rpc.example.invalid','https://rpc.example.invalid/#fragment','file:///tmp/rpc','not a url'])assert.throws(()=>participantRpc(url));
});
test('user-owned runtime refuses a missing, legacy or downgraded signing policy',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sicara-participant-policy-'));
 try{
  await assert.rejects(assertParticipantTrust(dir));
  await privateSave(join(dir,'live-mode.json'),JSON.stringify({version:1}));await assert.rejects(assertParticipantTrust(dir));
  await writeFile(join(dir,'live-mode.json'),JSON.stringify({chainTrust:'cross-checked-trusted-rpc'}));await assertParticipantTrust(dir);
  await writeFile(join(dir,'live-mode.json'),JSON.stringify({chainTrust:'trusted-single-server-test-only'}));await assert.rejects(assertParticipantTrust(dir));
 }finally{await rm(dir,{recursive:true,force:true});}
});
