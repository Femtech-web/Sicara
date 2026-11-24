import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {createVault,openVault,privateDirectory,privateSave,privateRead,type LocalIdentity} from '../../packages/custody/companion-vault';
import {participant,enrollmentContext,type Enrollment,type Role} from '../../packages/custody/enrollment';
import {witnessServer} from '../../packages/custody/journal-witness';
import {initializeJournal,journalOperation,reconcileJournal,reconcileInterrupted,reconcileUnchangedLiveImport,resumeUnchangedReturnObservation,assertJournalReady} from '../../packages/custody/loan-journal';
import {listen,close} from '../../packages/shared/http';
test('checkpoint delivery failure reconciles the exact completed mutation without rerunning it; missing receipt stays blocked',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sicara-journal-recovery-')),password=Buffer.from('disposable-long-journal-password'),ids:LocalIdentity[]=[],servers:ReturnType<typeof witnessServer>[]=[];
 try{
  for(const role of ['client','cosigner','lender']){const p=join(dir,role);await createVault(p,password);ids.push(await openVault(p,password));}
  const enrollment:Enrollment={version:1,loan:randomBytes(16).toString('hex'),network:'zcash-testnet',purpose:'custody',participants:ids.map((id,i)=>participant(id,(['client','cosigner','lender'] as Role[])[i]))},context=enrollmentContext(enrollment),home=join(dir,'journal');
  await privateDirectory(home);await privateSave(join(home,'enrollment.json'),JSON.stringify(enrollment));
  for(let i=1;i<3;i++){const s=witnessServer(join(dir,'peer-'+i),context,ids[0].publicKey,ids[i]);servers.push(s);await listen(s);}
  const pins=servers.map((s,i)=>({url:`http://127.0.0.1:${(s.address() as {port:number}).port}`,publicKey:ids[i+1].publicKey})) as [{url:string;publicKey:string},{url:string;publicKey:string}];
  const job={id:'11'.repeat(16),mode:'testnet-default',digest:'22'.repeat(32)},policy={job:job.id,digest:job.digest},draft={bytes:'x'.repeat(43000)},receiver={test:'synthetic'};
  await privateDirectory(join(home,'signing/jobs'));await privateDirectory(join(home,'signing/policies'));
  for(const [path,value]of Object.entries({[`jobs/${job.id}.json`]:job,[`policies/${job.id}.json`]:policy,[`draft-${job.id}.json`]:draft,'receiver.json':receiver}))await privateSave(join(home,'signing',path),JSON.stringify(value));
  await initializeJournal(home,ids[0],context,pins);let mutations=0;
  // Reproduce the bounded-read failure during a duplicate import. No signing
  // outcome exists and all imported bytes were in the previous checkpoint.
  await assert.rejects(journalOperation(home,ids[0],{action:'import-live-job',job,policy},()=>privateRead(join(home,'signing',`draft-${job.id}.json`))));
  await assert.rejects(reconcileUnchangedLiveImport(home,ids[0],{job,policy,draft:{bytes:'changed'},receiver}));
  assert.equal((await reconcileUnchangedLiveImport(home,ids[0],{job,policy,draft,receiver})).state,'unchanged-import-reconciled-without-signing');
  await assertJournalReady(home,ids[0]);
  await assert.rejects(journalOperation(home,ids[0],{action:'native-loan-step',step:'confirm-settled-release',sending:false,extra:{scenario:'default'}},async()=>{throw new Error('Not confirmed yet');}));
  let observations=0;
  assert.equal((await resumeUnchangedReturnObservation(home,ids[0],async()=>{observations++;return {state:'awaiting-confirmations'};})).state,'awaiting-confirmations');
  assert.equal(observations,1);await assertJournalReady(home,ids[0]);
  await assert.rejects(journalOperation(home,ids[0],{operation:'one'},async()=>{mutations++;await privateSave(join(home,'native-completed.json'),'exact-bytes');await close(servers[1]);return {nativeResult:'one'};}));
  await assert.rejects(assertJournalReady(home,ids[0]));
  const next=witnessServer(join(dir,'peer-2'),context,ids[0].publicKey,ids[2]);servers[1]=next;await listen(next,Number(new URL(pins[1].url).port));
  assert.equal(await reconcileInterrupted(home,ids[0]),true,'A restarted signer completes this itself');assert.equal(await reconcileInterrupted(home,ids[0]),false);assert.equal(mutations,1);assert.equal((await readFile(join(home,'native-completed.json'))).toString(),'exact-bytes');await assertJournalReady(home,ids[0]);
  const scan={action:'native-loan-step',step:'scan',sending:false,extra:{scenario:'default'}};
  await assert.rejects(journalOperation(home,ids[0],scan,async()=>{await privateSave(join(home,'partial.json'),'{}');throw new Error('Connection lost');}));await assert.rejects(assertJournalReady(home,ids[0]));
  assert.equal(await reconcileInterrupted(home,ids[0]),false,'A scan that wrote something stays blocked');await rm(join(home,'partial.json'));
  assert.equal(await reconcileInterrupted(home,ids[0]),true,'A scan that wrote nothing closes empty');await assertJournalReady(home,ids[0]);
  await assert.rejects(journalOperation(home,ids[0],{operation:'two'},async()=>{throw new Error('Native outcome unknown');}));
  assert.equal(await reconcileInterrupted(home,ids[0]),false,'Any other unfinished operation stays blocked');
  await assert.rejects(reconcileUnchangedLiveImport(home,ids[0],{job,policy,draft,receiver}));
  await assert.rejects(resumeUnchangedReturnObservation(home,ids[0],async()=>{observations++;return {};}));assert.equal(observations,1);
  await assert.rejects(reconcileJournal(home,ids[0]));await assert.rejects(assertJournalReady(home,ids[0]));
 }finally{for(const s of servers.reverse())await close(s);for(const id of ids)id.destroy();password.fill(0);await rm(dir,{recursive:true,force:true});}
});
