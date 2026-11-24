import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,access} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {createVault,exportBackup,restoreVault,openVault} from '../../packages/custody/companion-vault';
import {bindCompanion,reviewContext,approveContext} from '../../packages/custody/local-consent';
import {nativeCall} from '../../packages/shared/native-process';import {nativeRole} from '../../packages/signing/native-role';
import {roleServer,clientServer} from '../../packages/participant/role-server';import {listen,close} from '../../packages/shared/http';
const binary=resolve('.local/native-target/release/sicara-native');
test('real ZIP32 root restores identically and local consent gates actual native FROST signing and restart',async()=>{
 const temp=await mkdtemp(join(tmpdir(),'sicara-client-')),home=join(temp,'roles'),vault=join(temp,'vault'),restored=join(temp,'restored'),password=Buffer.from('disposable-long-password-for-local-tests'),token='a'.repeat(64),origin='http://127.0.0.1:3000';
 const servers:ReturnType<typeof roleServer>[]=[];
 try{
  await createVault(vault,password);const identity=await openVault(vault,password);try{
   const first=await nativeCall(binary,['--companion-keys'],{seed:identity.seed.toString('hex')});assert.equal(first.thresholdReady,false);assert.equal(Object.keys(first).sort().join(','),'network,thresholdReady,version,walletFingerprint');
   await exportBackup(vault,join(temp,'backup'),password);await restoreVault(restored,join(temp,'backup'),password);const recovered=await openVault(restored,password);try{assert.deepEqual(await nativeCall(binary,['--companion-keys'],{seed:recovered.seed.toString('hex')}),first);}finally{recovered.destroy();}
   await promisify(execFile)(binary,['--local-role-fixture',home],{env:{NODE_ENV:'test',RAYON_NUM_THREADS:'2'},timeout:90000,maxBuffer:2000});
   const manifest=JSON.parse(await readFile(join(home,'manifest.json'),'utf8')),clientHome=join(home,'client');await bindCompanion(clientHome,vault,identity);
   await assert.rejects(nativeRole(binary,clientHome,{action:'commit',job:manifest.job}));await assert.rejects(access(join(clientHome,'rounds')));
   const context=await reviewContext(clientHome,manifest.job),j=context.job;
   const effects=await nativeCall(binary,['--inspect-lock'],{custodyKey:j.custodyKey,nullifier:j.nullifier,pczt:j.pczt});assert.equal(effects.digest,j.digest);assert.equal(effects.privateReturnPolicyVerified,true);assert.equal(effects.plaintextPresent,false);
   const draft=JSON.parse(await readFile(join(clientHome,`draft-${manifest.job}.json`),'utf8')),receiver=JSON.parse(await readFile(join(clientHome,'receiver.json'),'utf8'));
   const privateReview=await nativeCall(binary,['--review-client'],{fullPczt:draft.pczt,receiverFvk:receiver.fvk});assert.equal(privateReview.digest,j.digest);assert.equal(privateReview.receivedZatoshis,'90000');assert.match(String(privateReview.recipient),/^utest1/);
   assert.deepEqual(await nativeCall(binary,['--review-client'],{fullPczt:j.pczt,receiverFvk:receiver.fvk}),privateReview);
   await assert.rejects(nativeCall(binary,['--review-client'],{fullPczt:draft.pczt,receiverFvk:'00'.repeat(96)}));
   await approveContext(clientHome,manifest.job,vault,identity,Buffer.from(JSON.stringify(context.statement)));
   const co=roleServer({home:join(home,'cosigner'),binary,mode:'offline-fixture',role:'cosigner',token}),lender=roleServer({home:join(home,'lender'),binary,mode:'offline-fixture',role:'lender',token});servers.push(co,lender);
   const coUrl=await listen(co),lenderUrl=await listen(lender);
   const options={home:clientHome,binary,mode:'offline-fixture' as const,job:manifest.job,origin,cosigner:{url:coUrl,token},lender:{url:lenderUrl,token}};
   const client=clientServer(options);servers.push(client);const url=await listen(client);
   const request=(endpoint:string)=>fetch(endpoint+'/self-check',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{}'});
   const response=await request(url);assert.equal(response.status,200);assert.equal((await response.json()).check.state,'passed');
   const finished=join(clientHome,`finished-${manifest.job}.bin`),hash=createHash('sha256').update(await readFile(finished)).digest('hex');
   await close(client);servers.pop();const restarted=clientServer(options);servers.push(restarted);const next=await listen(restarted);assert.equal((await request(next)).status,200);assert.equal(createHash('sha256').update(await readFile(finished)).digest('hex'),hash);
  }finally{identity.destroy();}
 }finally{for(const s of servers.reverse())await close(s);password.fill(0);await rm(temp,{recursive:true,force:true});}
});
