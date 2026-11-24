import test from 'node:test';
import assert from 'node:assert/strict';
import {pairingGate,localAppOrigin} from '../../../packages/custody/pairing';
import {parseCompanionSession} from '../../../packages/model/companion';
test('paired status cannot claim wallet readiness, signing authority or deposits',()=>{
 const s={version:2,paired:true,scope:'local-setup',keys:'not-created',network:'zcash-testnet',walletReady:false,depositsEnabled:false,signingEnabled:false};
 assert.equal(parseCompanionSession(s).paired,true);
 for(const v of [{walletReady:true},{depositsEnabled:true},{signingEnabled:true},{seed:'forbidden'},{network:'mainnet'},{scope:'signing'},{keys:'unlocked'}])assert.throws(()=>parseCompanionSession({...s,...v}));
});
test('companion pairing pins the browser origin, consumes the local code and expires/revokes credentials',()=>{
 let now=1000;const origin='http://127.0.0.1:3000',g=pairingGate(origin,()=>now);
 assert.throws(()=>g.pair(g.localCode,'https://evil.example'));assert.throws(()=>g.pair('0'.repeat(16),origin));
 const p=g.pair(g.localCode.toLowerCase(),origin);assert.equal(g.authorized(p.token,origin),true);assert.equal(g.authorized(p.token,'http://localhost:3000'),false);
 assert.throws(()=>g.pair(g.localCode,origin));assert.equal(g.authorized('bad',origin),false);
 now=p.expiresAt;assert.equal(g.authorized(p.token,origin),false);
 const h=pairingGate(origin,()=>now),q=h.pair(h.localCode,origin);h.revoke();assert.equal(h.authorized(q.token,origin),false);
 const expired=pairingGate(origin,()=>now);now=expired.expiresAt;assert.throws(()=>expired.pair(expired.localCode,origin));
 const attempts=pairingGate(origin);for(let i=0;i<5;i++)assert.throws(()=>attempts.pair('bad',origin));assert.throws(()=>attempts.pair(attempts.localCode,origin));
 for(const u of ['https://example.com','http://127.0.0.1:3000/path','http://127.0.0.1:3000/','http://user@localhost:3000'])assert.throws(()=>localAppOrigin(u));
});
