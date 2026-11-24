import test from 'node:test';
import assert from 'node:assert/strict';
import {parseClientStatus,journey} from '../../../packages/model/status';
const sample={version:1,mode:'offline-fixture',services:{client:'online',cosigner:'online',lender:'offline'},check:{state:'idle',stage:'Ready'},liveDepositsEnabled:false,independentOperators:false,loan:null};
test('private client status preserves offline, loading, failure and restart states without enabling deposits',()=>{
 for(const state of ['idle','running','passed','failed']){const value=parseClientStatus({...sample,check:{state,stage:'A local signing check'}});assert.equal(value.check.state,state);assert.equal(value.services.lender,'offline');assert.equal(value.liveDepositsEnabled,false);}
 assert.deepEqual(journey.map(s=>s.id),['deposit','borrow','repay','return','recovery']);
});
test('client rejects leaked private fields, unknown authority and fake live-loan completion',()=>{
 for(const change of [{liveDepositsEnabled:true},{independentOperators:true},{loan:{state:'complete'}},{fvk:'private'},{services:{...sample.services,spendingKey:'private'}},{check:{state:'passed',stage:'fvk secret'}},{check:{state:'passed',stage:'Ready',keyPackage:'private'}},{check:{state:'passed',stage:'Ready',txid:'wrong'}}])assert.throws(()=>parseClientStatus({...sample,...change}));
});
