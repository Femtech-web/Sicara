import test from 'node:test';
import assert from 'node:assert/strict';
import {parseEnrolledRequest} from '../../../packages/participant/enrolled-http';
import {verifyEnrolledLender,verifyEnrolledSessionHeaders} from '../../../packages/signing/enrolled-live-session';
import {generateKeyPairSync,sign} from 'node:crypto';
const commit={action:'commit',job:'ab'.repeat(16),partner:'cosigner'};
test('enrolled transport rejects caller admissions, private material, wrong roles and malformed packages before reaching the journal',()=>{
 assert.equal(parseEnrolledRequest(commit,'client').job,commit.job);
 for(const changed of [{admission:'forged'},{keyPackage:'secret'},{rpc:'http://untrusted'},{job:'../outside'},{partner:'lender'},{action:'share'},{action:'package',commitments:{'01':'ab'}},{action:'finish',package:'a',shares:{'01':'ab','02':'cd'}},{authorization:'ab'}])assert.throws(()=>parseEnrolledRequest({...commit,...changed},'client'));
 assert.throws(()=>parseEnrolledRequest({...commit,action:'package',commitments:{'01':'ab','02':'cd'}},'cosigner'));
 assert.throws(()=>parseEnrolledRequest({...commit,action:'transparent'},'lender'));
 assert.equal(parseEnrolledRequest({...commit,action:'finish',package:'ab',shares:{'01':'ab','02':'cd'},authorization:'ab'},'client').action,'finish');
});
test('lender public descriptor is signed by the enrolled lender and bound to its loan and context',()=>{
 const key=generateKeyPairSync('ed25519'),identity=key.publicKey.export({type:'spki',format:'der'}).toString('hex'),session='ab'.repeat(16),context='cd'.repeat(32);
 const body=JSON.stringify({version:1,session,context,network:'zcash-testnet',publicKey:'02'+'12'.repeat(32),address:'tm'+'1'.repeat(33),broadcastEnabled:false});
 const packet={body,signature:sign(null,Buffer.from(body),key.privateKey).toString('hex')};assert.equal(verifyEnrolledLender(packet,session,context,identity).publicKey,'02'+'12'.repeat(32));
 for(const changed of [{...packet,body:body.replace('zcash-testnet','zcash-mainnet')},{...packet,signature:'00'.repeat(64)},{...packet,privateKey:'secret'}])assert.throws(()=>verifyEnrolledLender(changed,session,context,identity));
 assert.throws(()=>verifyEnrolledLender(packet,'ac'.repeat(16),context,identity));assert.throws(()=>verifyEnrolledLender(packet,session,'ce'.repeat(32),identity));
});

test('native session binding uses the serialized camelCase marker and cannot adopt a legacy wallet',()=>{
 const loan='ab'.repeat(16),context='cd'.repeat(32),s={version:1,id:loan,sealedEnrollment:true},p={version:1,session:loan,context,publicDepositsEnabled:false,independentOperators:false};
 verifyEnrolledSessionHeaders(s,p,loan,context);
 for(const bad of [{...s,sealedEnrollment:false},{version:1,id:loan,sealed_enrollment:true},{...s,id:'ef'.repeat(16)}])assert.throws(()=>verifyEnrolledSessionHeaders(bad,p,loan,context));
 for(const bad of [{...p,context:'ef'.repeat(32)},{...p,publicDepositsEnabled:true},{...p,independentOperators:true}])assert.throws(()=>verifyEnrolledSessionHeaders(s,bad,loan,context));
});
