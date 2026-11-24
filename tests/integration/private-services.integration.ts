import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,access,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash,randomBytes} from 'node:crypto';
import {roleServer,clientServer} from '../../packages/participant/role-server';import {listen,close} from '../../packages/shared/http';
import {parseClientStatus} from '../../packages/model/status';
const binary=resolve('.local/native-target/release/sicara-native');
test('separate HTTP roles verify shielded signing, reject unsafe requests and survive restart', {timeout:180_000},async()=>{
 const tmp=await mkdtemp(join(tmpdir(),'sicara-private-http-')),home=join(tmp,'roles'),origin='http://127.0.0.1:3001',token=randomBytes(32).toString('hex');
 let co:ReturnType<typeof roleServer>|undefined,lender:typeof co,client:ReturnType<typeof clientServer>|undefined;
 try{
  await promisify(execFile)(binary,['--local-role-fixture',home],{env:{NODE_ENV:'test',RAYON_NUM_THREADS:'2'},timeout:90_000,maxBuffer:2000});
  const manifest=JSON.parse(await readFile(join(home,'manifest.json'),'utf8'));
  const opts=(role:'cosigner'|'lender')=>({home:join(home,role),binary,mode:'offline-fixture' as const,role,token});
  co=roleServer(opts('cosigner'));lender=roleServer(opts('lender'));
  const coUrl=await listen(co),lenderUrl=await listen(lender);
  const clientOpts={home:join(home,'client'),binary,mode:'offline-fixture' as const,job:manifest.job,origin,cosigner:{url:coUrl,token},lender:{url:lenderUrl,token}};
  client=clientServer(clientOpts);const clientUrl=await listen(client);
  const request=(path:string,body?:unknown)=>fetch(clientUrl+path,{headers:{Origin:origin,Connection:'close',...(body?{'Content-Type':'application/json'}:{})},method:body?'POST':'GET',...(body?{body:JSON.stringify(body)}:{})});
  assert.equal((await fetch(coUrl+'/health')).status,403);
  assert.equal((await fetch(clientUrl+'/status',{headers:{Origin:'https://example.org'}})).status,403);
  assert.equal((await fetch(coUrl+'/round',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({action:'commit',job:manifest.job,fvk:'rejected'})})).status,400);
  const first=parseClientStatus(await (await request('/status')).json());assert.equal(first.services.cosigner,'online');
  await close(co);co=undefined;
  assert.equal((await request('/self-check',{})).status,422);
  assert.equal(parseClientStatus(await (await request('/status')).json()).check.state,'failed');
  await assert.rejects(access(join(home,'client/rounds')));
  co=roleServer(opts('cosigner'));await listen(co,Number(new URL(coUrl).port));
  const running=request('/self-check',{});
  await new Promise(done=>setTimeout(done,50));
  assert.equal((await request('/self-check',{})).status,409);
  assert.equal(parseClientStatus(await (await request('/status')).json()).check.state,'running');
  const signed=await running;assert.equal(signed.status,200);const result=await signed.json();assert.equal(result.check.state,'passed');
  const finished=join(home,`client/finished-${manifest.job}.bin`);const digest=createHash('sha256').update(await readFile(finished)).digest('hex');
  await close(client);client=undefined;await close(co);co=undefined;
  co=roleServer(opts('cosigner'));await listen(co,Number(new URL(coUrl).port));
  client=clientServer(clientOpts);await listen(client,Number(new URL(clientUrl).port));
  const resumed=await request('/self-check',{});assert.equal(resumed.status,200);assert.equal((await resumed.json()).check.txid,result.check.txid);
  assert.equal(createHash('sha256').update(await readFile(finished)).digest('hex'),digest);
  const backup=await request('/self-check/backup',{});assert.equal(backup.status,200);assert.equal((await backup.json()).check.txid,result.check.txid);
  const state=parseClientStatus(await (await request('/status')).json());assert.equal(state.liveDepositsEnabled,false);assert.equal(state.loan,null);
  for(const role of ['cosigner','lender']){const config=JSON.parse(await readFile(join(home,role,'role.json'),'utf8'));assert.deepEqual(Object.keys(config).sort(),['group','keyPackage','mode','role','version']);await assert.rejects(access(join(home,role,'receiver.json')));}
  // Malformed packages cannot rebind a saved signing nonce.
  assert.equal((await fetch(coUrl+'/round',{method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({action:'share',job:manifest.job,package:'00'})})).status,422);
  await writeFile(join(tmp,'result.json'),JSON.stringify({txid:result.check.txid,scope:'offline-fixture',restartExact:true,backupVerified:true,publicDepositsEnabled:false}));
 }finally{if(client)await close(client);if(co)await close(co);if(lender)await close(lender);await rm(tmp,{recursive:true,force:true});}
});
