import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createVault,openVault,exportBackup,privateRead} from '../../../packages/custody/companion-vault';
import {userOnboarding} from '../../../packages/custody/user-onboarding';
import {parseUserOnboarding,type UserOnboarding} from '../../../packages/model/onboarding';
const example:UserOnboarding={version:1,mode:'user-owned',network:'zcash-testnet',keyOwnership:'locally-unlocked',backup:'verified',loan:null,enrollment:'not-selected',chainPolicy:'not-configured',chainVerified:false,independentOperatorsVerified:false,depositsEnabled:false,signingEnabled:false};
test('browser onboarding cannot claim financial authority, unverified readiness or disclose private fields',()=>{
 assert.deepEqual(parseUserOnboarding(example),example);
 for(const change of [{depositsEnabled:true},{signingEnabled:true},{chainVerified:true},{independentOperatorsVerified:true},{seed:'forbidden'},{amount:'123'},{password:'forbidden'},{network:'zcash-mainnet'},{enrollment:'confirmed'},{chainPolicy:'strict'},{loan:'../other-profile'}])assert.throws(()=>parseUserOnboarding({...example,...change}));
});
test('onboarding follows this unlocked profile and verified backup; partial enrollment never becomes ready',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sicara-user-onboarding-')),vault=join(dir,'user'),other=join(dir,'other'),password=Buffer.from('disposable-onboarding-password'),loan='ab'.repeat(16);
 try{
  await createVault(vault,password);await createVault(other,password);
  const identity=await openVault(vault,password),foreign=await openVault(other,password);
  try{
   let status=await userOnboarding(vault,identity);assert.equal(status.backup,'required');assert.equal(status.enrollment,'not-selected');
   await exportBackup(vault,join(dir,'backup.vault'),password);
   status=await userOnboarding(vault,identity,loan);assert.equal(status.backup,'verified');assert.equal(status.enrollment,'required');
   assert.equal(status.loan,loan);assert.equal(status.depositsEnabled,false);
   await assert.rejects(userOnboarding(vault,foreign,loan));await assert.rejects(userOnboarding(vault,identity,'../other'));
   await mkdir(join(vault,'loans',loan),{recursive:true,mode:0o700});status=await userOnboarding(vault,identity,loan);assert.equal(status.enrollment,'review-required');assert.equal(status.chainPolicy,'not-configured');
   const receipt=JSON.parse((await privateRead(join(vault,'backup-verified.json'))).toString());receipt.signature='00'.repeat(64);await writeFile(join(vault,'backup-verified.json'),JSON.stringify(receipt));await assert.rejects(userOnboarding(vault,identity,loan));
  }finally{identity.destroy();foreign.destroy();}
 }finally{password.fill(0);await rm(dir,{recursive:true,force:true});}
});
