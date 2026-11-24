import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,chmod,symlink,mkdir,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createVault,openVault,exportBackup,restoreVault,vaultStatus,privateRead,privateSave,requireBackup} from '../../../packages/custody/companion-vault';
import {bindCompanion,reviewContext,approveContext,assertLocalConsent} from '../../../packages/custody/local-consent';
const password=Buffer.from('disposable-test-only-long-password');
test('encrypted root recovery preserves identity, rejects tampering and cannot resume signing',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sicara-vault-')),home=join(dir,'original'),restored=join(dir,'restored'),backup=join(dir,'backup.json');
 try{
  assert.equal(await vaultStatus(home),'not-created');await createVault(home,password);assert.equal(await vaultStatus(home),'locked');
  const identity=await openVault(home,password);try{
   const bytes=await readFile(join(home,'root.vault'));assert.equal(bytes.includes(identity.seed),false);
   await assert.rejects(openVault(home,Buffer.from('wrong-but-long-password')));
   await assert.rejects(createVault(home,password));await assert.rejects(requireBackup(home,identity));
   await exportBackup(home,backup,password);await requireBackup(home,identity);
   await restoreVault(restored,backup,password);const recovered=await openVault(restored,password);try{assert.equal(recovered.fingerprint,identity.fingerprint);assert.equal(recovered.seed.equals(identity.seed),true);assert.throws(()=>recovered.sign(Buffer.from('no signing')));}finally{recovered.destroy();}
   assert.equal(await vaultStatus(restored),'recovery-only');await assert.rejects(restoreVault(home,backup,password));
   const tampered=JSON.parse(bytes.toString());tampered.mode='recovery-only';await writeFile(join(home,'root.vault'),JSON.stringify(tampered));await assert.rejects(openVault(home,password));
   identity.destroy();assert.throws(()=>identity.sign(Buffer.from('locked')));
  }finally{identity.destroy();}
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('private vault files reject permissive access and symlinks',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sicara-files-'));try{
  const f=join(dir,'secret'),link=join(dir,'link');await privateSave(f,'not-a-secret');await chmod(f,0o644);await assert.rejects(privateRead(f));await chmod(f,0o600);await symlink(f,link);await assert.rejects(privateRead(link));assert.equal((await privateRead(f)).toString(),'not-a-secret');
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('client consent rejects missing backup, changed job/policy/key, expiry and forged receipts',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sicara-consent-')),vault=join(dir,'vault'),home=join(dir,'client'),job='1'.repeat(32);
 try{
  await createVault(vault,password);await mkdir(join(home,'jobs'),{recursive:true,mode:0o700});await mkdir(join(home,'policies'),{mode:0o700});
  await privateSave(join(home,'role.json'),JSON.stringify({role:'client',keyPackage:'fixture'}));
  const j=JSON.stringify({id:job,mode:'testnet-paid-return',digest:'a'.repeat(64),pczt:'fixture'}),p=JSON.stringify({destination:'original'});
  await privateSave(join(home,'jobs',job+'.json'),j);await privateSave(join(home,'policies',job+'.json'),p);
  const id=await openVault(vault,password);try{
   await assertLocalConsent(home,job);await assert.rejects(bindCompanion(home,vault,id));
   await exportBackup(vault,join(dir,'backup'),password);await bindCompanion(home,vault,id);await assert.rejects(assertLocalConsent(home,job));
   const statement=Buffer.from(JSON.stringify((await reviewContext(home,job)).statement));await approveContext(home,job,vault,id,statement,1000);
   await assertLocalConsent(home,job,1000);await assertLocalConsent(home,job,1500);await assert.rejects(assertLocalConsent(home,job,901000));await assert.rejects(assertLocalConsent(home,job,999));
   await writeFile(join(home,'jobs',job+'.json'),j.replace('fixture','changed'));await assert.rejects(assertLocalConsent(home,job,1500));await assert.rejects(approveContext(home,job,vault,id,statement,1500));await writeFile(join(home,'jobs',job+'.json'),j);
   await writeFile(join(home,'policies',job+'.json'),'{}');await assert.rejects(assertLocalConsent(home,job,1500));await writeFile(join(home,'policies',job+'.json'),p);
   const receipts=join(home,'consents',job),file=(await readdir(receipts))[0],saved=await readFile(join(receipts,file),'utf8'),forged=JSON.parse(saved);forged.signature='0'.repeat(128);await writeFile(join(receipts,file),JSON.stringify(forged));await assert.rejects(assertLocalConsent(home,job,1500));await writeFile(join(receipts,file),saved);
   await writeFile(join(home,'role.json'),JSON.stringify({role:'client',keyPackage:'changed'}));await assert.rejects(assertLocalConsent(home,job,1500));
  }finally{id.destroy();}
 }finally{await rm(dir,{recursive:true,force:true});}
});
