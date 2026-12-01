import test from 'node:test';
import assert from 'node:assert/strict';
import {recordedLoans} from '../../../src/features/proof/model/records';
import {nextStep,parseReplay,previousStep,replayFrames} from '../../../src/features/proof/model/replay';
import {explorer,outcomeOf,zcashTransactions} from '../../../packages/model/public-evidence';

test('each recorded run replays to its real ending, showing every transaction once',()=>{
 assert.deepEqual(recordedLoans.map(l=>l.id),['ui','normal','default','backup','max']);
 for(const {id,record,replay} of recordedLoans){
  const {frames}=replayFrames(replay,record),last=frames.at(-1)!;
  assert.ok(last.view.done,`${id} ends finished`);
  assert.equal(last.journey.phase,outcomeOf(record)==='unpaid'?'claimed':'complete');
  for(const f of frames)assert.ok(f.view.steps.filter(s=>s.state==='current').length===(f.view.done?0:1),`${id} shows one current step at ${f.at}`);
  const shown=frames.flatMap(f=>f.txs.map(t=>t.href));
  const expected=[...Object.values(record.sepolia.transactions),record.sepolia.deploymentTx].map(explorer.sepoliaTx).concat(zcashTransactions(record).map(t=>explorer.zcashTx(t.txid)));
  for(const href of expected)assert.equal(shown.filter(h=>h===href).length,1,`${id} shows ${href} once`);
 }
});

test('the unpaid run ends on the unpaid path and counts the offers it took back',()=>{
 const unpaid=recordedLoans.find(l=>l.id==='default')!,{frames,unusedOffers}=replayFrames(unpaid.replay,unpaid.record);
 assert.deepEqual(frames.at(-1)!.view.steps.map(s=>s.id),['fund','deposit','setup','borrow','repay','default','claim']);
 assert.equal(frames.at(-1)!.view.steps.find(s=>s.id==='repay')!.state,'missed');
 assert.equal(unusedOffers,5);
 assert.ok(recordedLoans.filter(l=>l.id!=='default').every(l=>replayFrames(l.replay,l.record).unusedOffers===0));
});

test('step navigation skips whole steps in both directions',()=>{
 const normal=recordedLoans.find(l=>l.id==='normal')!,{frames}=replayFrames(normal.replay,normal.record);
 const id=(i:number)=>frames[i].view.current.id,a=nextStep(frames,0);
 assert.notEqual(id(a),id(0));
 assert.equal(previousStep(frames,a),0);
 assert.equal(previousStep(frames,a+1)===a||id(a+1)!==id(a),true);
 assert.equal(nextStep(frames,frames.length-1),frames.length-1);
 assert.throws(()=>parseReplay({...normal.replay,events:[{at:1,kind:'state',phase:'nonsense',stage:null,step:'x'}]}),/Invalid replay/);
});
