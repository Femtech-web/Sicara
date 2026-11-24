import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,access,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runDefault} from '../isolated/run-default';
const session='ab'.repeat(16),txid='cd'.repeat(32);
async function fixture(){
 const base=await mkdtemp(join(tmpdir(),'sicara-default-coordinator-'));
 await mkdir(join(base,'client'));await mkdir(join(base,'public'));
 await writeFile(join(base,'client/funding-split.json'),JSON.stringify({session,network:'zcash-testnet',fundingMode:'single-default',txid}));
 await writeFile(join(base,'client/default-scan.json'),JSON.stringify({notes:[{txid,value:'200000',spent:false}]}));
 return base;
}
test('coordinator never deploys for unconfirmed or wrong collateral and releases its process lock',async()=>{
 for(const mode of ['unconfirmed','wrong-note']){
  const base=await fixture();const stages:string[]=[];
  try{
   if(mode==='wrong-note')await writeFile(join(base,'client/default-scan.json'),JSON.stringify({notes:[{txid:'other',value:'200000',spent:false}]}));
   await assert.rejects(runDefault(session,{base,execute:async(label)=>{stages.push(label);return JSON.stringify({state:mode==='unconfirmed'?'awaiting-deposit':'confirmed-note-found',confirmedUnspentNotes:mode==='unconfirmed'?0:1});}}));
   assert.deepEqual(stages,['confirmed-collateral']);
   await assert.rejects(access(join(base,'client/default-coordinator.lock')));
  }finally{await rm(base,{recursive:true,force:true});}
 }
});
test('coordinator refuses old decisions before any live operation',async()=>{
 for(const name of ['client/default-decision.json','client/default-cancel-intent.json','public/default-market.json']){
  const base=await fixture();try{await writeFile(join(base,name),'{}');await assert.rejects(runDefault(session,{base,execute:async()=>{assert.fail('No live operation allowed');}}),/reconciliation/);}finally{await rm(base,{recursive:true,force:true});}
 }
});
test('short EVM windows and rejected locks cannot reach registration or borrowing',async()=>{
 for(const mode of ['short-window','bad-lock','valid']){
  const base=await fixture(),stages:string[]=[];
  try{
   const work=runDefault(session,{base,now:()=>1000,execute:async(label)=>{
    stages.push(label);
    if(label==='fresh-market')await writeFile(join(base,'public/default-market.json'),JSON.stringify({repaymentCutoff:mode==='short-window'?1179:1600}));
    if(label==='freeze-and-early-rejection'&&mode==='bad-lock')throw new Error('Timelock not proven');
    // Deliberately include a pnpm-style engine warning containing inline JSON.
    return 'WARN wanted {"node":"22"}\n'+JSON.stringify({state:'confirmed-note-found',confirmedUnspentNotes:1});
   }});
   if(mode==='valid'){const result=await work;assert.equal(result.publicDepositsEnabled,false);assert.deepEqual(stages,['confirmed-collateral','fresh-market','supply','freeze-and-early-rejection','register','borrow']);}
   else {await assert.rejects(work);assert.ok(!stages.includes('register')&&!stages.includes('borrow'));if(mode==='short-window')assert.ok(!stages.includes('freeze-and-early-rejection'));}
  }finally{await rm(base,{recursive:true,force:true});}
 }
});
