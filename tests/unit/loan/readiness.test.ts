import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertIntakeOpen,attestationMessage,readinessReport,requiredDrills,type ReadinessDeps} from '../../../packages/loan/readiness';
import {enrollmentContext} from '../../../packages/custody/enrollment';
const borrower=`0x${'b'.repeat(40)}`,lender=`0x${'c'.repeat(40)}`,tx=(c:string)=>c.repeat(64),hash=(c:string)=>`0x${c.repeat(64)}`;
const roles=['client','cosigner','lender'] as const,loan='1'.repeat(32);
async function setup(){
 const root=await mkdtemp(join(tmpdir(),'sicara-readiness-'));
 const journey=async(name:string,session:string,state:object,report:object,trust='zec-rocks-with-second-operator-mined-anchor')=>{
  const dir=join(root,'.local/loan-journeys',name),live=join(root,'.local/isolated-live',session);await mkdir(dir,{recursive:true});await mkdir(join(live,'public'),{recursive:true});
  await writeFile(join(dir,'state.json'),JSON.stringify({session,setup:'user-enrollment',...state}));
  await writeFile(join(dir,'wallet-borrower.json'),JSON.stringify({address:borrower}));await writeFile(join(dir,'wallet-lender.json'),JSON.stringify({address:lender}));
  await writeFile(join(live,'session.json'),JSON.stringify({trust}));await writeFile(join(live,'public/default-sepolia.json'),JSON.stringify(report));
 };
 const transactions={supply:{hash:hash('1')},repay:{hash:hash('2')},withdrawPrincipalAndInterest:{hash:hash('3')}};
 await journey('normal','1'.repeat(32),{phase:'complete',returnTxid:tx('a')},{transactions});
 await journey('default','2'.repeat(32),{phase:'claimed',claimTxid:tx('b')},{transactions});
 await writeFile(join(root,'.local/isolated-live','2'.repeat(32),'public/default-early-rejection.json'),'{}');
 await journey('backup','3'.repeat(32),{phase:'complete',refundTxid:tx('c')},{transactions});
 const keys=roles.map(()=>generateKeyPairSync('ed25519')),participants=keys.map((k,i)=>({role:roles[i],identity:k.publicKey.export({type:'spki',format:'der'}).toString('hex'),transport:generateKeyPairSync('x25519').publicKey.export({type:'spki',format:'der'}).toString('hex')}));
 const enrollment={version:1,loan,network:'zcash-testnet',purpose:'custody',participants};
 const statement=(i:number,over:{administrator?:string;host?:string}={})=>{const a={role:roles[i],administrator:`admin ${i}`,host:`host-${i}`,...over};return {...a,signature:sign(null,Buffer.from(attestationMessage(loan,a)),keys[i].privateKey).toString('hex')};};
 const manifest={version:1,normal:'normal',default:'default',backup:'backup',roster:{loan,enrollment,attestations:roles.map((_,i)=>statement(i))}};
 await writeFile(join(root,'.local/isolated-live',loan,'public/enrollment.json'),JSON.stringify({context:enrollmentContext(enrollment as never)}));
 await mkdir(join(root,'.local/evidence/drills'),{recursive:true});
 for(const id of requiredDrills)await writeFile(join(root,'.local/evidence/drills',`${id}.json`),JSON.stringify({id,method:id==='reorg'?'simulated':'live',passed:true,checks:[{name:'held',passed:true}],ranAt:1}));
 const write=async(m:object)=>{await mkdir(join(root,'.local/readiness'),{recursive:true});await writeFile(join(root,'.local/readiness/manifest.json'),JSON.stringify(m));};
 await write(manifest);
 const deps:ReadinessDeps={zcashConfirmations:async()=>12,sepoliaReceipt:async h=>({from:h===hash('1')||h===hash('3')?lender:borrower,status:'success'}),sourcesAgree:async()=>true};
 return {root,manifest,write,deps,statement,journey,transactions,done:()=>rm(root,{recursive:true,force:true})};
}
const failing=(r:Awaited<ReturnType<typeof readinessReport>>)=>r.gates.filter(g=>!g.passed).map(g=>g.id);

test('nothing opens without evidence',async()=>{
 const root=await mkdtemp(join(tmpdir(),'sicara-readiness-'));
 try{
  const r=await readinessReport(root,{zcashConfirmations:async()=>0,sepoliaReceipt:async()=>null,sourcesAgree:async()=>true});
  assert.equal(r.ready,false);assert.deepEqual(failing(r),['independent-operators','normal-loan','unpaid-default','backup-return','failure-drills']);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('all gates pass only on real signatures and chain state',async()=>{
 const s=await setup();
 try{
  assert.equal((await readinessReport(s.root,s.deps)).ready,true);
  await assert.rejects(assertIntakeOpen(s.root,s.deps,false),/closed/,'Passing checks alone do not open deposits');
  await assertIntakeOpen(s.root,s.deps,true);
  assert.deepEqual(failing(await readinessReport(s.root,{...s.deps,zcashConfirmations:async()=>9})),['normal-loan','unpaid-default','backup-return'],'Depth comes from the chain, not saved state');
  assert.deepEqual(failing(await readinessReport(s.root,{...s.deps,sepoliaReceipt:async()=>({from:borrower,status:'success'})})),['normal-loan'],'The lender must really be the other wallet');
  assert.deepEqual(failing(await readinessReport(s.root,{...s.deps,sepoliaReceipt:async()=>({from:lender,status:'reverted'})})),['normal-loan']);
  assert.deepEqual(failing(await readinessReport(s.root,{...s.deps,sourcesAgree:async()=>{throw new Error('down');}})),['live-sources']);
  const unread=await readinessReport(s.root,{...s.deps,sepoliaReceipt:async()=>{throw new Error('pruned');}});
  assert.deepEqual(failing(unread),['normal-loan'],'A receipt no endpoint has fails closed');
  assert.match(unread.gates.find(g=>g.id==='normal-loan')!.detail,/could not be read/,'and says why, rather than blaming the sender');
 }finally{await s.done();}
});

test('same-administrator setups, forged statements and test runs do not count',async()=>{
 const s=await setup();
 try{
  const check=async(attestations:object[])=>{await s.write({...s.manifest,roster:{...s.manifest.roster,attestations}});return failing(await readinessReport(s.root,s.deps));};
  assert.deepEqual(await check([s.statement(0),s.statement(1,{administrator:'ADMIN 0 '}),s.statement(2)]),['independent-operators'],'Same person');
  assert.deepEqual(await check([s.statement(0),s.statement(1,{host:'HOST-0'}),s.statement(2)]),['independent-operators'],'Same machine');
  const forged={...s.statement(1),administrator:'someone else'};
  assert.deepEqual(await check([s.statement(0),forged,s.statement(2)]),['independent-operators'],'Edited after signing');
  assert.deepEqual(await check([s.statement(0),s.statement(1)]),['independent-operators'],'Two of three');
  await s.write(s.manifest);
  await s.journey('normal','1'.repeat(32),{phase:'complete',returnTxid:tx('a'),setup:'fresh-enrollment'},{transactions:s.transactions});
  assert.deepEqual(failing(await readinessReport(s.root,s.deps)),['normal-loan'],'A same-host test run is not acceptance');
  await s.journey('normal','1'.repeat(32),{phase:'complete',returnTxid:tx('a')},{transactions:s.transactions},'owner-approved-single-server-isolated-test-only');
  assert.deepEqual(failing(await readinessReport(s.root,s.deps)),['normal-loan'],'A single-source run is not acceptance');
  await rm(join(s.root,'.local/evidence/drills/signer-outage.json'));
  const r=await readinessReport(s.root,s.deps);assert.ok(r.gates.find(g=>g.id==='failure-drills')?.detail.includes('signer-outage'));
  await writeFile(join(s.root,'.local/evidence/drills/signer-outage.json'),JSON.stringify({id:'signer-outage',method:'live',passed:true,checks:[{name:'a',passed:true},{name:'b',passed:false}],ranAt:1}));
  assert.ok(failing(await readinessReport(s.root,s.deps)).includes('failure-drills'),'One failed check fails the drill');
 }finally{await s.done();}
});

test('operator statements must describe the people who ran the funded loan',async()=>{
 const s=await setup();
 try{
  assert.deepEqual(failing(await readinessReport(s.root,s.deps)),[]);
  await s.write({...s.manifest,normal:'backup'});
  assert.ok(failing(await readinessReport(s.root,s.deps)).includes('independent-operators'),'A loan run without them does not count');
  await s.write(s.manifest);
  await writeFile(join(s.root,'.local/isolated-live',loan,'public/enrollment.json'),JSON.stringify({context:'other'}));
  assert.deepEqual(failing(await readinessReport(s.root,s.deps)),['independent-operators'],'Nor does a different roster on the same loan');
 }finally{await s.done();}
});
