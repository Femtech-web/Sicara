import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {assertUnsignedPreparation,archiveUnsignedPreparation} from '../../../packages/loan/unpledged-preparation';
test('unsigned preparation archival preserves exact evidence and refuses any signing activity',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sicara-unsigned-')),source=join(dir,'source'),home=join(dir,'roles');
 try{
  for(const role of ['client','cosigner','lender']){await mkdir(join(home,role),{recursive:true});await mkdir(join(source,role),{recursive:true});}
  await mkdir(join(source,'public'));for(const role of ['cosigner','lender'])await writeFile(join(home,role,'http-token'),role);
  // A failed setup can stop before enrolling the client. Missing client files
  // must not conceal activity already recorded by either actual signer.
  await rm(join(home,'client'),{recursive:true});await assertUnsignedPreparation(source,home);
  await mkdir(join(home,'lender','rounds'));await writeFile(join(home,'lender','rounds','nonce'),'reserved');
  await assert.rejects(assertUnsignedPreparation(source,home));await rm(join(home,'lender','rounds'),{recursive:true});
  await mkdir(join(home,'client'));
  await assertUnsignedPreparation(source,home);await mkdir(join(home,'client','admissions'));await writeFile(join(home,'client','admissions','nonce'),'reserved');
  await assert.rejects(assertUnsignedPreparation(source,home));await rm(join(home,'client','admissions'),{recursive:true});
  await writeFile(join(source,'public','default-market.json'),'exact-market');await writeFile(join(source,'client','default-default-draft.json'),'exact-draft');
  const archive=join(dir,'archive');await archiveUnsignedPreparation(source,home,archive);
  assert.equal(await readFile(join(archive,'public-default-market.json'),'utf8'),'exact-market');assert.equal(await readFile(join(archive,'client-default-default-draft.json'),'utf8'),'exact-draft');assert.equal(await readFile(join(home,'lender','http-token'),'utf8'),'lender');
 }finally{await rm(dir,{recursive:true,force:true});}
});
