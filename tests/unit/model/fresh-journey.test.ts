import test from 'node:test';
import assert from 'node:assert/strict';
import {parseFreshJourney,type FreshJourney} from '../../../packages/model/fresh-journey';
import {parseClientStatus} from '../../../packages/model/status';
const journey:FreshJourney={session:'12'.repeat(16),name:'fresh-test',phase:'fund-wallet',step:'Prepare test wallet.',depositTxid:null,returnTxid:null,pool:null,maturity:null,expiry:null,verifiedAt:null,actionsEnabled:false,roleLocalSigning:true,independentOperators:false};
test('fresh journey rejects private material, invented completion and promotion to public deposit authority',()=>{
 assert.equal(parseFreshJourney(journey).phase,'fund-wallet');
 for(const changed of [{fvk:'secret'},{phase:'complete'},{step:'keyPackage secret'},{maturity:-1},{depositTxid:'not a hash'},{independentOperators:true}])assert.throws(()=>parseFreshJourney({...journey,...changed}));
 const s={version:1,mode:'isolated-live-loan',services:{client:'online',cosigner:'offline',lender:'online'},check:{state:'idle',stage:'Ready'},liveDepositsEnabled:false,independentOperators:false,loan:null,journey};
 assert.equal(parseClientStatus(s).journey?.session,journey.session);assert.throws(()=>parseClientStatus({...s,mode:'offline-fixture'}));assert.throws(()=>parseClientStatus({...s,liveDepositsEnabled:true}));
});

// Retry metadata cannot invent a financial action or bypass read-only checks.
test('verification waiting state accepts only a saved borrow/return retry and never arbitrary actions',()=>{
 const waiting={...journey,phase:'verification-pending',verification:{resume:'borrow'}};assert.equal(parseFreshJourney(waiting).verification?.resume,'borrow');
 for(const changed of [{verification:undefined},{verification:{resume:'withdraw'}},{verification:{resume:'borrow',privateKey:'secret'}},{phase:'borrowed'}])assert.throws(()=>parseFreshJourney({...waiting,...changed}));
});
