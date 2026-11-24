import test from 'node:test';import assert from 'node:assert/strict';
import {assertChainObservation,chainSources,enrollmentChainTrust,VerificationUnavailable} from '../../../packages/verification/chain-verification';
const request={height:100,blockHash:'11'.repeat(32),root:'22'.repeat(32),expiry:200,utxo:{test:true}},now=100000;
const source=(i:number)=>({source:chainSources[i][0],operator:chainSources[i][1]});
const valid={state:'verified',kind:'cross-checked-trusted-rpc',network:'zcash-testnet',height:100,blockHash:request.blockHash,root:request.root,tipHeight:150,observedAt:now,broadcastEnabled:false,utxoVerified:true,escrowVerified:false,canonicalConsensusProven:false,independentSources:2,sources:[source(0),source(2)]};
test('strict signing never accepts single-source fallback, stale data, changed root, fabricated source or unverified UTXO',()=>{
 assert.equal(assertChainObservation(valid,request,'cross-checked-trusted-rpc',now),valid);
 for(const change of [{kind:'trusted-single-server-test-only'},{independentSources:1,sources:[source(0)]},{sources:[source(0),source(1)]},{sources:[source(0),source(0)]},{sources:[source(0),{source:'https://attacker.invalid',operator:'ecc'}]},{observedAt:now-30001},{observedAt:now+1},{root:'33'.repeat(32)},{blockHash:'33'.repeat(32)},{height:99},{tipHeight:108},{tipHeight:180},{utxoVerified:false},{canonicalConsensusProven:true}])assert.throws(()=>assertChainObservation({...valid,...change},request,'cross-checked-trusted-rpc',now));
 assert.throws(()=>assertChainObservation({...valid,state:'verification-unavailable'},request,'cross-checked-trusted-rpc',now),VerificationUnavailable);
 assert.throws(()=>assertChainObservation({...valid,state:'verification-unavailable',kind:'trusted-single-server-test-only'},request,'cross-checked-trusted-rpc',now),e=>!(e instanceof VerificationUnavailable));
});
test('test-only source trust stays explicitly pinned and cannot masquerade as strict verification',()=>{
 const isolated={...valid,kind:'trusted-single-server-test-only',independentSources:1,sources:[source(0)]};assert.doesNotThrow(()=>assertChainObservation(isolated,request,'trusted-single-server-test-only',now));
 assert.throws(()=>assertChainObservation({...isolated,sources:[source(2)]},request,'trusted-single-server-test-only',now));
 assert.equal(enrollmentChainTrust({}),'trusted-single-server-test-only');assert.equal(enrollmentChainTrust({chainTrust:'cross-checked-trusted-rpc'}),'cross-checked-trusted-rpc');assert.throws(()=>enrollmentChainTrust({chainTrust:'automatic-single-server-fallback'}));
});
