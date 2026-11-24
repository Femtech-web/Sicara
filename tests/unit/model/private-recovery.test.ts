import test from 'node:test';
import assert from 'node:assert/strict';
import {parseLiveLoan,type LiveLoan} from '../../../packages/model/live-loan';
import {parseClientStatus} from '../../../packages/model/status';
const loan:LiveLoan={session:'12'.repeat(16),scenario:'default',pool:`0x${'11'.repeat(20)}`,loanId:`0x${'11'.repeat(32)}`,phase:'prepare',tip:110,maturity:100,transitionConfirmations:10,defaultTxid:'22'.repeat(32),claimTxid:null,verifiedAt:Date.now(),actionsEnabled:false,lenderReceiptVerified:false,borrowerSurplusVerified:false};
test('funded recovery status has no amounts or private signing material and cannot invent completion',()=>{
 assert.equal(parseLiveLoan(loan).phase,'prepare');
 for(const changed of [{phase:'complete'},{claimTxid:'bad'},{tip:-1},{fvk:'secret'},{phase:'complete',claimTxid:'33'.repeat(32),lenderReceiptVerified:true,borrowerSurplusVerified:false}])assert.throws(()=>parseLiveLoan({...loan,...changed}));
 const status={version:1,mode:'isolated-live-recovery',services:{client:'online',cosigner:'offline',lender:'offline'},check:{state:'idle',stage:'Pinned loan'},liveDepositsEnabled:false,independentOperators:false,loan};
 assert.equal(parseClientStatus(status).loan?.session,loan.session);
 assert.throws(()=>parseClientStatus({...status,mode:'offline-fixture'}));
 assert.throws(()=>parseClientStatus({...status,liveDepositsEnabled:true}));
});
