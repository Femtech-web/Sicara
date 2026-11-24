import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {witnessAction} from '../../../packages/custody/journal-witness';
import {sha256} from '../../../packages/custody/companion-vault';
test('witness checkpoint history rejects reset, rollback, conflicting intent and incomplete records',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sicara-witness-')),context='a'.repeat(64),init={version:1 as const,recovery:false,context,owner:'test',sequence:0,hash:'b'.repeat(64),operation:sha256('initial:'+context),challenge:'c'.repeat(64)};
 try{
  await assert.rejects(witnessAction(dir,{...init,action:'status'}));const initial=await witnessAction(dir,{...init,action:'init'});assert.equal(initial.pending,false);
  const start={...init,sequence:1,operation:'d'.repeat(64)};assert.equal((await witnessAction(dir,{...start,action:'begin'})).pending,true);assert.equal((await witnessAction(dir,{...start,action:'begin'})).pending,true);
  await assert.rejects(witnessAction(dir,{...start,operation:'e'.repeat(64),action:'begin'}));await assert.rejects(witnessAction(dir,{...init,action:'init'}));
  const finish={...start,hash:'f'.repeat(64)};assert.equal((await witnessAction(dir,{...finish,action:'finish'})).sequence,1);assert.equal((await witnessAction(dir,{...finish,action:'finish'})).pending,false);
  await assert.rejects(witnessAction(dir,{...start,action:'begin'}));await assert.rejects(witnessAction(dir,{...finish,hash:'0'.repeat(64),action:'finish'}));
  await writeFile(join(dir,'00000002.intent'),'');await assert.rejects(witnessAction(dir,{...init,action:'status'}));await unlink(join(dir,'00000002.intent'));
  await unlink(join(dir,'00000001.intent'));await assert.rejects(witnessAction(dir,{...init,action:'status'}));
 }finally{await rm(dir,{recursive:true,force:true});}
});
