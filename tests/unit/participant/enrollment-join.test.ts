import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createVault,exportBackup,openVault} from '../../../packages/custody/companion-vault';
import {checkEnrollmentAgreement,enrolledRole,roles} from '../../../packages/custody/enrollment';
import {joinEnrollment,participantPlan,tunnelPlan,witnessPlan} from '../../../packages/participant/enrollment-join';
import {decodeInvite,encodeInvite,newRelayToken,relayClient,relayServer} from '../../../packages/custody/enrollment-relay';
import {listen,close} from '../../../packages/shared/http';
import {participantConfig} from '../../../packages/participant/participant-runtime';
const binary=resolve('.local/native-target/release/sicara-native');
const ports={signing:47221,escrow:47224,witness:47240};

test('the relay holds packets first-write-wins behind its token, and an invite cannot point at plain remote HTTP',async()=>{
 const token=newRelayToken(),relay=relayServer(token),port=await listen(relay.server,0).then(()=>(relay.server.address() as {port:number}).port);
 try{
  const client=relayClient({url:`http://127.0.0.1:${port}`,token});
  assert.equal(await client.get('roster/client'),null);
  await client.put('roster/client',{a:1});await client.put('roster/client',{a:1});
  await assert.rejects(client.put('roster/client',{a:2}),/refused/,'A packet cannot be replaced');
  assert.deepEqual(await client.get('roster/client'),{a:1});
  await assert.rejects(relayClient({url:`http://127.0.0.1:${port}`,token:newRelayToken()}).get('roster/client'),/unavailable/);
 }finally{await close(relay.server);}
 const invite={url:'https://relay.example',token,loan:'a'.repeat(32)};
 assert.deepEqual(decodeInvite(encodeInvite(invite)),invite);
 assert.throws(()=>decodeInvite(encodeInvite({...invite,url:'http://relay.example'})),/Invalid invite/);
 assert.throws(()=>decodeInvite(encodeInvite({...invite,loan:'x'})),/Invalid invite/);
});

test('the port plans match what each participant serves and needs',()=>{
 for(const role of roles){
  const config=participantPlan(role,'a'.repeat(32));assert.doesNotThrow(()=>participantConfig(config));
  assert.equal(config.witnesses.length,4);
  for(const t of tunnelPlan(role))assert.notEqual(t.peer,role,'never tunnels to itself');
 }
 assert.equal(new Set(witnessPlan().map(w=>w.port)).size,12);
 assert.ok(!tunnelPlan('cosigner').some(t=>t.port>=43221&&t.port<=43226),'only the coordinator calls signing services');
});

test('three separate vaults complete real key setup through the relay without any share crossing it',{skip:!existsSync(binary)&&'native binary not built'},async()=>{
 const root=await mkdtemp(join(tmpdir(),'sicara-join-')),token=newRelayToken(),relay=relayServer(token),loan='b'.repeat(32);
 await listen(relay.server,0);const url=`http://127.0.0.1:${(relay.server.address() as {port:number}).port}`;
 const identities=[],codes:string[]=[];
 try{
  for(const role of roles){const vault=join(root,role),password=Buffer.from('correct horse '+role);await createVault(vault,password);await exportBackup(vault,join(vault,'root-backup.vault'),password);identities.push({role,vault,identity:await openVault(vault,password)});}
  const results=await Promise.all(identities.map(({role,vault,identity})=>joinEnrollment({vault,binary,identity,role,loan,relay:relayClient({url,token}),minimumZats:21_000_000,ports,pollMs:50,initializeClient:false,confirmRoster:async code=>{codes.push(code);}})));
  assert.equal(new Set(codes).size,1,'Everyone sees the same roster code');
  const groups=new Set<string>();
  for(const {role,vault,identity} of identities)for(const purpose of ['custody','escrow']){
   const home=join(vault,'loans',loan,purpose);await checkEnrollmentAgreement(home,identity);
   const own=await enrolledRole(home,identity);assert.equal(own.role,role);groups.add(`${purpose}:${own.material.group}`);
   assert.equal(JSON.parse(await readFile(join(home,'live-mode.json'),'utf8')).chainTrust,'mined-anchor-second-operator');
  }
  assert.equal(groups.size,2,'One custody group and one escrow group, shared by all three');
  assert.deepEqual(JSON.parse(await readFile(join(identities[0].vault,'loans',loan,'participant.json'),'utf8')),results[0].config);
  // The client now holds the peers' service tokens; the relay never saw them in the clear.
  const peers=JSON.parse(await readFile(join(identities[0].vault,'loans',loan,'peers.json'),'utf8'));
  assert.deepEqual(Object.keys(peers).sort(),['client','cosigner','lender']);
  const stored=relay.values().join('\n');
  for(const value of [peers.cosigner.token,peers.lender.token])assert.ok(!stored.includes(value),'Tokens cross the relay encrypted');
  assert.ok(!/keyPackage|signingShare|signing_share|"seed"/i.test(stored),'No key material on the relay');
  const lenderPeers=JSON.parse(await readFile(join(identities[2].vault,'loans',loan,'peers.json'),'utf8'));
  assert.equal(lenderPeers.cosigner.token,peers.cosigner.token,'The lender can call the cosigner for its claim');
  assert.equal(lenderPeers.client,undefined,'Nobody receives the client service token');
 }finally{for(const {identity} of identities)identity.destroy();await close(relay.server);await rm(root,{recursive:true,force:true});}
});
