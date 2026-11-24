import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,readdir,cp,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawn} from 'node:child_process';
import {randomBytes,createHash} from 'node:crypto';
import {createVault,openVault,exportBackup,restoreVault,privateSave,type LocalIdentity} from '../../packages/custody/companion-vault';
import {roles,enrollmentContext,type Enrollment,type Participant,type Role} from '../../packages/custody/enrollment';
import {witnessServer,checkpoint,type WitnessPin} from '../../packages/custody/journal-witness';
import {enrolledRoleServer} from '../../packages/participant/enrolled-http';
import {listen,close} from '../../packages/shared/http';
import {createServer} from 'node:http';
import {startParticipant,type ParticipantConfig} from '../../packages/participant/participant-runtime';
import {userOnboarding} from '../../packages/custody/user-onboarding';
const binary=resolve('.local/native-target/release/sicara-native');
test('fresh local roots enroll in separate DKG processes, sign with sealed shares and recover only the exact witnessed journal',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sicara-enrollment-')),password='disposable-enrollment-test-password',loan=randomBytes(16).toString('hex'),ids={} as Record<Role,LocalIdentity>,profiles={} as Record<Role,string>;
 const servers:ReturnType<typeof witnessServer>[]=[],endpoints={} as Record<Role,{url:string;token:string}>,homes={} as Record<Role,string>;
 async function action(role:Role,a:string,input:unknown={},home=homes[role],vault=profiles[role]){
  if(a==='round'&&home===homes[role]&&endpoints[role]){
   const peer=endpoints[role],r=await fetch(new URL('/round',peer.url),{method:'POST',headers:{Authorization:`Bearer ${peer.token}`,'Content-Type':'application/json'},body:JSON.stringify((input as {request:unknown}).request)});
   if(!r.ok)throw new Error('Enrolled role rejected HTTP round');return await r.json() as Record<string,unknown>;
  }
  return await new Promise<Record<string,unknown>>((accept,reject)=>{const p=spawn(process.execPath,['--import','tsx','tests/integration/fixtures/enrollment-role.ts',home,vault,role,binary],{cwd:process.cwd(),env:{PATH:process.env.PATH,NODE_ENV:'test'},stdio:['pipe','pipe','pipe']});let out='',error='';p.stderr.on('data',b=>{error+=b;if(error.length>500)error='diagnostic-limit';});p.stdout.on('data',b=>{out+=b;if(out.length>300000)p.kill();});p.once('error',reject);p.once('close',code=>{if(code!==0)return reject(new Error(`Participant rejected (${role}, ${a}, ${error.trim()})`));try{accept(JSON.parse(out));}catch{reject(new Error('Invalid participant result'));}});p.stdin.end(JSON.stringify({password,action:a,input}));});
 }
 try{
  const participants:Participant[]=[];
  for(const role of roles){profiles[role]=join(dir,'profiles',role);homes[role]=join(profiles[role],'loans',loan,'custody');await createVault(profiles[role],Buffer.from(password));await exportBackup(profiles[role],join(dir,role+'-root-backup'),Buffer.from(password));ids[role]=await openVault(profiles[role],Buffer.from(password));participants.push(await action(role,'identity') as Participant);}
  let custody:Enrollment|undefined;
  for(const purpose of ['custody','escrow'] as const){
   const e:Enrollment={version:1,loan,network:'zcash-testnet',purpose,participants};if(purpose==='custody')custody=e;
   const original={...homes};if(purpose==='escrow')for(const role of roles)homes[role]=join(profiles[role],'loans',loan,'escrow');
   const one:Record<string,unknown>={},two:Record<string,unknown>={},final:Record<string,unknown>={};
   for(const role of roles)one[role]=await action(role,'start',{enrollment:e});
   // Exact replay is cached; an invalid message cannot silently restart the ceremony.
   assert.deepEqual(await action('client','start',{enrollment:e}),one.client);
   const hostile=join(dir,'hostile-'+purpose);await cp(homes.client,hostile,{recursive:true});const bad=structuredClone((one.cosigner as {messages:unknown[]}).messages[0]) as {signature:string};bad.signature='0'.repeat(128);
   await assert.rejects(action('client','exchange',{enrollment:e,messages:[bad,(one.lender as {messages:unknown[]}).messages[0]]},hostile));
   for(const role of roles){const messages=roles.filter(r=>r!==role).flatMap(r=>(one[r] as {messages:unknown[]}).messages);two[role]=await action(role,'exchange',{enrollment:e,messages});}
   for(const role of roles){const messages=roles.filter(r=>r!==role).flatMap(r=>(two[r] as {messages:{body:string}[]}).messages.filter(p=>JSON.parse(p.body).recipient===role));final[role]=await action(role,'finish',{enrollment:e,messages});}
   const acknowledgments=roles.flatMap(r=>(final[r] as {messages:unknown[]}).messages);for(const role of roles)await action(role,'confirm-enrollment',{messages:acknowledgments});
   assert.equal((final.client as {group:string}).group,(final.cosigner as {group:string}).group);assert.equal((final.client as {group:string}).group,(final.lender as {group:string}).group);
   for(const role of roles){for(const f of ['start.sealed','exchange.sealed','finish.sealed']){const bytes=await readFile(join(homes[role],f));assert.equal(bytes.includes(Buffer.from('keyPackage')),false);assert.equal(bytes.includes(ids[role].seed),false);}assert.deepEqual((await readdir(homes[role])).filter(n=>roles.includes(n as Role)),[]);}
   if(purpose==='escrow'){assert.notEqual(await readFile(join(homes.client,'enrollment.json'),'utf8'),await readFile(join(original.client,'enrollment.json'),'utf8'));Object.assign(homes,original);}
  }
  // Real DKG enrollments now also boot with one human-owned vault per runtime.
  const owned=await userOnboarding(profiles.client,ids.client,loan);assert.equal(owned.enrollment,'confirmed');assert.equal(owned.backup,'verified');assert.equal(owned.depositsEnabled,false);assert.equal(owned.chainPolicy,'not-configured');
  const wrongRole=await userOnboarding(profiles.cosigner,ids.cosigner,loan);assert.equal(wrongRole.enrollment,'review-required');
  // Reserve distinct available ports without assuming a fixed test port is free.
  const reservations=Array.from({length:5},()=>createServer()),ports:number[]=[];
  try{for(const s of reservations)ports.push(Number(new URL(await listen(s)).port));}finally{for(const s of reservations)await close(s);}
  const config:ParticipantConfig={version:1,loan,role:'client',chainTrust:'cross-checked-trusted-rpc',mode:'witness-only',signingPort:ports[0],witnesses:[{purpose:'custody',owner:'cosigner',port:ports[1]},{purpose:'custody',owner:'lender',port:ports[2]},{purpose:'escrow',owner:'cosigner',port:ports[3]},{purpose:'escrow',owner:'lender',port:ports[4]}]};
  await assert.rejects(startParticipant({vault:profiles.client,binary,identity:ids.cosigner,config}));
  await assert.rejects(startParticipant({vault:profiles.client,binary,identity:ids.client,config:{...config,mode:'signing'}})); // no strict live pin
  const occupied=createServer();await listen(occupied,ports[2]);
  try{await assert.rejects(startParticipant({vault:profiles.client,binary,identity:ids.client,config}));const released=createServer();try{await listen(released,ports[1]);}finally{await close(released);}}finally{await close(occupied);}
  const runtime=await startParticipant({vault:profiles.client,binary,identity:ids.client,config});
  try{assert.equal(runtime.status.independentOperatorsVerified,false);assert.equal(runtime.status.publicDepositsEnabled,false);assert.equal(runtime.status.mode,'witness-only');}finally{await runtime.stop();await runtime.stop();}
  for(const port of ports){const s=createServer();try{await listen(s,port);}finally{await close(s);}}
  // Transport startup only: no live job is authorized or submitted. A policy
  // downgrade after startup must be rejected before a nonce/journal operation.
  const pin=join(homes.client,'live-mode.json'),token=randomBytes(32).toString('hex');
  await privateSave(pin,JSON.stringify({chainTrust:'cross-checked-trusted-rpc'}));await privateSave(join(profiles.client,'participant-service.token'),token);
  const strict=await startParticipant({vault:profiles.client,binary,identity:ids.client,config:{...config,mode:'signing'}});
  try{
   const url=`http://127.0.0.1:${config.signingPort}`,headers={Authorization:`Bearer ${token}`};
   assert.equal((await fetch(url+'/health',{headers})).status,200);
   await writeFile(pin,JSON.stringify({chainTrust:'trusted-single-server-test-only'}));
   assert.equal((await fetch(url+'/round',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify({action:'commit',job:'ab'.repeat(16),partner:'cosigner'})})).status,422);
   assert.equal((await readdir(join(homes.client,'signing'))).includes('rounds'),false);
  }finally{await strict.stop();await rm(pin);}
  const pins={} as Record<Role,[WitnessPin,WitnessPin]>;
  for(const role of roles){const list:WitnessPin[]=[];for(const peer of roles.filter(r=>r!==role)){const s=witnessServer(join(dir,'witness',role,peer),enrollmentContext(custody!),ids[role].publicKey,ids[peer]);servers.push(s);list.push({url:await listen(s),publicKey:ids[peer].publicKey});}pins[role]=list as [WitnessPin,WitnessPin];await action(role,'initialize-journal',{witnesses:pins[role]});}
  // An offline witness blocks readiness without mutating signing state; restarting
  // the same witness preserves its head and permits the exact pending user workflow.
  await close(servers[1]);await assert.rejects(action('client','check'));
  const restartedWitness=witnessServer(join(dir,'witness','client','lender'),enrollmentContext(custody!),ids.client.publicKey,ids.lender);servers[1]=restartedWitness;await listen(restartedWitness,Number(new URL(pins.client[1].url).port));await action('client','check');
  for(const role of roles){const token=randomBytes(32).toString('hex'),server=await enrolledRoleServer({home:homes[role],binary,identity:ids[role],token});servers.push(server);endpoints[role]={url:await listen(server),token};}
  const peer=endpoints.client;
  assert.equal((await fetch(new URL('/health',peer.url))).status,403);
  assert.equal((await fetch(new URL('/health',peer.url),{headers:{Authorization:`Bearer ${peer.token}`,Origin:'http://127.0.0.1:3000'}})).status,403);
  assert.equal((await fetch(new URL('/round',peer.url),{method:'POST',headers:{Authorization:`Bearer ${peer.token}`,'Content-Type':'application/json'},body:JSON.stringify({action:'commit',job:'a'.repeat(32),partner:'cosigner',admission:'forged'})})).status,422);
  await action('client','check'); // rejected HTTP input cannot advance the journal
  const job=await action('client','fixture');for(const role of ['cosigner','lender'] as const)await action(role,'import-job',{job});
  await assert.rejects(action('client','round',{request:{action:'commit',job:job.id,partner:'cosigner'}}));
  const oldBackup=join(dir,'old-loan-backup');await action('client','backup-loan',{destination:oldBackup});await action('client','approve',{job:job.id});
  const a=await action('client','round',{request:{action:'commit',job:job.id,partner:'cosigner'}}),b=await action('cosigner','round',{request:{action:'commit',job:job.id,partner:'cosigner'}});
  const pack=await action('client','round',{request:{action:'package',job:job.id,partner:'cosigner',commitments:{[String(a.signer)]:a.commitment,[String(b.signer)]:b.commitment}}});
  const left=await action('client','round',{request:{action:'share',job:job.id,partner:'cosigner',package:pack.package}}),right=await action('cosigner','round',{request:{action:'share',job:job.id,partner:'cosigner',package:pack.package}});
  const request={action:'finish',job:job.id,partner:'cosigner',package:pack.package,shares:{[String(a.signer)]:left.share,[String(b.signer)]:right.share}},signed=await action('client','round',{request});assert.equal(signed.transactionVerified,true);assert.equal(signed.broadcastEnabled,false);
  const rootRecovery=join(dir,'recovered-profile');await restoreVault(rootRecovery,join(dir,'client-root-backup'),Buffer.from(password));
  await assert.rejects(action('client','restore-loan',{backup:oldBackup},join(dir,'stale-restored'),rootRecovery));
  const latest=join(dir,'latest-loan-backup');await action('client','backup-loan',{destination:latest});const recovered=join(dir,'latest-restored');await action('client','restore-loan',{backup:latest},recovered,rootRecovery);
  await assert.rejects(action('client','round',{request},recovered,rootRecovery)); // consent is not restored
  await action('client','approve',{job:job.id},recovered,rootRecovery);
  const before=createHash('sha256').update(await readFile(join(recovered,'signing',`finished-${job.id}.bin`))).digest('hex');const resumed=await action('client','round',{request},recovered,rootRecovery);assert.equal(resumed.txid,signed.txid);assert.equal(createHash('sha256').update(await readFile(join(recovered,'signing',`finished-${job.id}.bin`))).digest('hex'),before);
  // Original device is now behind the recovered client's peer checkpoint.
  await assert.rejects(action('client','check'));await action('client','check',{},recovered,rootRecovery);
  const nonceDir=join(recovered,'signing','rounds',String(job.id),'cosigner'),originalNonce=await readFile(join(nonceDir,'nonce.json'));await writeFile(join(nonceDir,'nonce.json'),'{}');await assert.rejects(action('client','round',{request},recovered,rootRecovery));await writeFile(join(nonceDir,'nonce.json'),originalNonce);await action('client','check',{},recovered,rootRecovery);
  const h=JSON.parse(await readFile(join(recovered,'journal-head.json'),'utf8'));await checkpoint(pins.client[0],enrollmentContext(custody!),ids.client,'begin',{sequence:h.sequence+1,hash:h.hash,operation:randomBytes(32).toString('hex')});await assert.rejects(action('client','check',{},recovered,rootRecovery));await assert.rejects(action('client','backup-loan',{destination:join(dir,'uncertain-backup')},recovered,rootRecovery));
 }finally{for(const s of servers.reverse())await close(s);for(const id of Object.values(ids))id.destroy();await rm(dir,{recursive:true,force:true});}
});
