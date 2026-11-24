import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {freshJourney} from '../../../packages/loan/fresh-journey';
import {LocalApprovalRequired} from '../../../packages/signing/enrolled-approval';
import {parseFreshJourney} from '../../../packages/model/fresh-journey';
test('enrolled runner pauses before broadcast and resumes the exact prepared deposit, without legacy provisioning',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sicara-enrolled-runner-')),name='enrolled-test',session='ab'.repeat(16),dir=join(root,'.local/loan-journeys',name),client=join(root,'.local/isolated-live',session,'client');const old=process.env.SICARA_SEPOLIA_RPC_URL;process.env.SICARA_SEPOLIA_RPC_URL='http://127.0.0.1:1';
 let approved=false,preparations=0,sends=0;
 const backend={session,fundingAddress:'utest1'+'q'.repeat(100),health:async()=>({cosigner:'online' as const,lender:'online' as const}),refundApproval:async()=>{},checkNoteAtPeers:async()=>{},fundingReady:async()=>true,evm:async()=>{throw new Error('No EVM in this fixture');},roleSign:async()=>{throw new Error('No signing in this fixture');},native:async(action:string)=>{if(action==='fresh-deposit-prepare'){preparations++;await writeFile(join(client,'fresh-deposit-packet.json'),'{}');return {};}if(action==='fresh-send'){if(!approved)throw new LocalApprovalRequired('deposit','cd'.repeat(32));sends++;return {txid:'ef'.repeat(32)};}throw new Error('Unexpected native action');}};
 try{await mkdir(dir,{recursive:true});await mkdir(client,{recursive:true});await writeFile(join(dir,'config.json'),JSON.stringify({name,session,mode:'isolated-enrolled-client-test',publicDepositsEnabled:false}));const r=await freshJourney(root,name,true,backend),signal=new AbortController().signal;
  await r.run('fund-wallet',signal);assert.equal(r.snapshot().phase,'deposit');await r.run('deposit',signal);assert.equal(r.snapshot().phase,'awaiting-approval');assert.equal(sends,0);parseFreshJourney(r.snapshot());
  const readOnly=await freshJourney(root,name,false,backend);await assert.rejects(readOnly.run('resume-approved',signal));assert.equal(readOnly.snapshot().phase,'awaiting-approval');
  approved=true;await r.run('resume-approved',signal);assert.equal(r.snapshot().phase,'deposit-pending');assert.equal(preparations,1);assert.equal(sends,1);assert.equal(r.snapshot().approval,undefined);parseFreshJourney(r.snapshot());
  await assert.rejects(freshJourney(root,name,true));await assert.rejects(freshJourney(root,name,true,{...backend,session:'12'.repeat(16)}));
 }finally{if(old===undefined)delete process.env.SICARA_SEPOLIA_RPC_URL;else process.env.SICARA_SEPOLIA_RPC_URL=old;await rm(root,{recursive:true,force:true});}
});

test('early return checks keep the loan pending and require both actual receipt and spent collateral before completion',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sicara-enrolled-return-')),name='enrolled-test',session='ab'.repeat(16),dir=join(root,'.local/loan-journeys',name),old=process.env.SICARA_SEPOLIA_RPC_URL;process.env.SICARA_SEPOLIA_RPC_URL='http://127.0.0.1:1';
 let result:Record<string,unknown>={state:'awaiting-confirmations'};
 const backend={session,fundingAddress:'utest1'+'q'.repeat(100),health:async()=>({cosigner:'online' as const,lender:'online' as const}),refundApproval:async()=>{},checkNoteAtPeers:async()=>{},fundingReady:async()=>true,evm:async()=>{throw new Error('Must not withdraw');},roleSign:async()=>{throw new Error('Must not sign again');},native:async(action:string)=>{assert.equal(action,'confirm-settled-release');return result;}};
 try{await mkdir(dir,{recursive:true});await writeFile(join(dir,'config.json'),JSON.stringify({name,session,mode:'isolated-enrolled-client-test'}));await writeFile(join(dir,'state.json'),JSON.stringify({session,name,phase:'return-pending',step:'Awaiting return',depositTxid:'11'.repeat(32),returnTxid:'22'.repeat(32),pool:null,maturity:null,expiry:null,verifiedAt:null,actionsEnabled:true,roleLocalSigning:true,independentOperators:false}));
  const r=await freshJourney(root,name,true,backend),signal=new AbortController().signal;await r.run('refresh',signal);assert.equal(r.snapshot().phase,'return-pending');
  result={state:'normal-threshold-return-confirmed'};await assert.rejects(r.run('confirm-return',signal));assert.equal(r.snapshot().phase,'return-pending');
  result={state:'normal-threshold-return-confirmed',recipientReceiptVerified:true,frozenCollateralSpent:true};await r.run('confirm-return',signal);assert.equal(r.snapshot().phase,'returned');
 }finally{if(old===undefined)delete process.env.SICARA_SEPOLIA_RPC_URL;else process.env.SICARA_SEPOLIA_RPC_URL=old;await rm(root,{recursive:true,force:true});}
});

test('verification outage preserves the saved loan and retries its same job, while read-only mode cannot resume signing',async()=>{
 const {VerificationUnavailable}=await import('../../../packages/verification/chain-verification');
 const root=await mkdtemp(join(tmpdir(),'sicara-verification-wait-')),name='saved-loan',session='ab'.repeat(16),dir=join(root,'.local/loan-journeys',name),source=join(root,'.local/isolated-live',session),old=process.env.SICARA_SEPOLIA_RPC_URL;process.env.SICARA_SEPOLIA_RPC_URL='http://127.0.0.1:1';
 let available=false,attempts=0;const deposit='11'.repeat(32),job='22'.repeat(16);
 const backend={session,fundingAddress:'utest1'+'q'.repeat(100),health:async()=>({cosigner:'online' as const,lender:'online' as const}),refundApproval:async()=>{},checkNoteAtPeers:async()=>{},fundingReady:async()=>true,evm:async()=>{throw new Error('Must not deploy or borrow');},native:async()=>{throw new Error('Must not replace or broadcast collateral');},roleSign:async()=>{attempts++;if(!available)throw new VerificationUnavailable();throw new LocalApprovalRequired('default',job);}};
 try{await mkdir(dir,{recursive:true});await mkdir(join(source,'client'),{recursive:true});await mkdir(join(source,'public'),{recursive:true});await writeFile(join(source,'client/default-default-draft.json'),'{}');await writeFile(join(source,'public/default-market.json'),JSON.stringify({pool:'0x'+'33'.repeat(20)}));await writeFile(join(source,'public/default-sepolia.json'),JSON.stringify({supplyVerified:true}));await writeFile(join(dir,'config.json'),JSON.stringify({name,session,mode:'isolated-enrolled-client-test'}));await writeFile(join(dir,'state.json'),JSON.stringify({session,name,phase:'ready',step:'Saved deposit',depositTxid:deposit,returnTxid:null,pool:null,maturity:null,expiry:null,verifiedAt:null,actionsEnabled:true,roleLocalSigning:true,independentOperators:false}));
  const signal=new AbortController().signal,r=await freshJourney(root,name,true,backend);await r.run('borrow',signal);assert.equal(r.snapshot().phase,'verification-pending');assert.equal(r.snapshot().depositTxid,deposit);assert.deepEqual(r.snapshot().verification,{resume:'borrow'});parseFreshJourney(r.snapshot());
  const readOnly=await freshJourney(root,name,false,backend);await assert.rejects(readOnly.run('retry-verification',signal));assert.equal(attempts,1);
  available=true;await r.run('retry-verification',signal);assert.equal(r.snapshot().phase,'awaiting-approval');assert.equal(r.snapshot().approval?.id,job);assert.equal(r.snapshot().depositTxid,deposit);assert.equal(r.snapshot().verification,undefined);assert.equal(attempts,2);parseFreshJourney(r.snapshot());
 }finally{if(old===undefined)delete process.env.SICARA_SEPOLIA_RPC_URL;else process.env.SICARA_SEPOLIA_RPC_URL=old;await rm(root,{recursive:true,force:true});}
});
