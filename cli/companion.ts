/** Secret operations require a local terminal. No env files or chain writes. */
import {resolve,join,isAbsolute} from 'node:path';
import {companionServer} from '../packages/loan/companion-http';
import {listen,close} from '../packages/shared/http';
import {createVault,openVault,exportBackup,restoreVault,vaultStatus,privateRead} from '../packages/custody/companion-vault';
import {bindCompanion,reviewContext,approveContext} from '../packages/custody/local-consent';
import {nativeCall} from '../packages/shared/native-process';
import {hiddenPassword,confirmLocal} from '../packages/shared/local-prompt';
import {userOnboarding} from '../packages/custody/user-onboarding';
const root=resolve(import.meta.dirname,'..'),binary=join(root,'.local/native-target/release/sicara-native');
function name(v:string){if(!/^[a-z0-9-]{1,48}$/.test(v))throw new Error('Invalid local profile');return v;}
async function main(){
 let [action='serve',...args]=process.argv.slice(2);if(action.startsWith('http://')){args=[action,...args];action='serve';}
 if(action==='connect'){
  const [origin='http://127.0.0.1:3000',profile='default',loan,...extra]=args;
  if(extra.length||loan!==undefined&&!/^[a-f0-9]{32}$/.test(loan))throw new Error('Use connect ORIGIN PROFILE [LOAN_ID]');
  const home=join(root,'.local/companion',name(profile)),password=await hiddenPassword('Unlock your own companion locally: ');
  let identity:Awaited<ReturnType<typeof openVault>>;
  try{identity=await openVault(home,password);}finally{password.fill(0);}
  try{
   await userOnboarding(home,identity,loan);
   const c=companionServer(origin,()=>vaultStatus(home),()=>userOnboarding(home,identity,loan));
   try{await listen(c.server,43119);console.log(`Your user-owned companion\nWebsite: ${origin}\nPairing code: ${c.localCode}\nExpires in five minutes. Setup status only; no financial actions exposed.\nYour root is unlocked only in this process. No password is saved or sent to the browser.\nCtrl+C stops the companion and locks its in-memory identity.`);await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});}finally{await close(c.server);}
  }finally{identity.destroy();}return;
 }
 if(action==='serve'){
  const [origin='http://127.0.0.1:3000',profile='default',...extra]=args;if(extra.length)throw new Error('Invalid arguments');const home=join(root,'.local/companion',name(profile));
  const c=companionServer(origin,()=>vaultStatus(home));try{await listen(c.server,43119);console.log(`Sicara local companion\nWebsite: ${origin}\nPairing code: ${c.localCode}\nExpires in 5 minutes. Status access only; no spending request is exposed.\nKeys stay locked. Setup, backup and approval happen in your terminal.\nPress Ctrl+C to stop.`);await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});}finally{await close(c.server);}return;
 }
 const profile=action==='setup'?(args[0]??'default'):action==='restore'?(args[1]??'recovered'):action==='backup'?(args[1]??'default'):action==='bind'?(args[2]??'default'):(args[3]??'default');
 const home=join(root,'.local/companion',name(profile));
 if(!['setup','backup','restore','bind','approve'].includes(action))throw new Error('Use setup, backup, restore, serve, bind or approve');
 const max=({setup:1,backup:2,restore:2,bind:3,approve:4} as Record<string,number>)[action];if(args.length>max)throw new Error('Too many arguments');
 const password=await hiddenPassword(action==='setup'?'New password (at least 16 characters): ':'Local vault password: ');
 try{
  if(action==='setup'){
   const again=await hiddenPassword('Repeat password: ');try{if(!password.equals(again))throw new Error('Passwords differ');}finally{again.fill(0);}
   await createVault(home,password);
  }
  if(action==='backup'){if(!args[0]||!isAbsolute(args[0]))throw new Error('Absolute backup path required');await exportBackup(home,args[0],password);console.log('Encrypted backup saved and decrypted locally to verify recovery. Store it separately and keep your password safe.');return;}
  if(action==='restore'){if(!args[0]||!isAbsolute(args[0]))throw new Error('Absolute backup path required');await restoreVault(home,args[0],password);}
  const identity=await openVault(home,password);try{
   const k=await nativeCall(binary,['--companion-keys'],{seed:identity.seed.toString('hex')});
   if(k.version!==1||k.network!=='zcash-testnet'||k.thresholdReady!==false||typeof k.walletFingerprint!=='string'||!/^[a-f0-9]{64}$/.test(k.walletFingerprint))throw new Error('Key derivation rejected');
   if(['setup','restore'].includes(action)){console.log(`Local Zcash testnet root verified. Fingerprint: ${k.walletFingerprint}\n${action==='restore'?'Recovery-only: signing is blocked until loan records and nonce journals are reconciled.':'Next: create and verify an encrypted backup before binding a signing role.'}\nNo collateral address or deposit has been enabled. This root does not restore existing loan FROST shares.`);return;}
   const journey=name(args[0]),branch=action==='bind'?(args[1]??'default'):(args[2]??'default');if(!['default','escrow'].includes(branch))throw new Error('Invalid role branch');
   const roleHome=join(root,'.local/private-loans',journey,...(branch==='escrow'?['escrow']:[]),'client');
   if(action==='bind'){
    await privateRead(join(roleHome,'role.json'));await confirmLocal(`Bind local approval to this existing ${journey}/${branch} client role? This does not replace its key share or change its custody setup. Type BIND: `,'BIND');await bindCompanion(roleHome,home,identity);console.log('Local approval is now required before every native signing round for this client role.');return;
   }
   const job=args[1],review=await reviewContext(roleHome,job),j=review.job;
   const effects=await nativeCall(binary,['--inspect-lock'],{custodyKey:j.custodyKey,nullifier:j.nullifier,pczt:j.pczt});
   if(effects.digest!==j.digest||effects.nullifier!==j.nullifier||effects.plaintextPresent!==false||effects.expiryHeight!==j.expiry)throw new Error('Native effects differ from job');
   if(j.mode!=='testnet-default'&&effects.privateReturnPolicyVerified!==true)throw new Error('Private return policy rejected');
   const draft=JSON.parse((await privateRead(join(roleHome,`draft-${job}.json`),2_000_000)).toString()),receiver=JSON.parse((await privateRead(join(roleHome,'receiver.json'))).toString());
   if(draft.digest!==j.digest||draft.redactedPczt!==j.pczt||draft.custodyKey!==j.custodyKey||draft.nullifier!==j.nullifier)throw new Error('Private draft differs from job');
   const output=await nativeCall(binary,['--review-client'],{fullPczt:draft.pczt,receiverFvk:receiver.fvk});
   if(output.digest!==j.digest||output.network!=='zcash-testnet'||typeof output.recipient!=='string'||!output.recipient.startsWith('utest1')||typeof output.receivedZatoshis!=='string'||!/^\d+$/.test(output.receivedZatoshis))throw new Error('Private output review rejected');
   const privateReviewHash=JSON.stringify({draft,receiver});
   const statement=Buffer.from(JSON.stringify(review.statement));
   console.log(JSON.stringify({network:'zcash-testnet',journey,branch,job,operation:j.mode,digest:j.digest,expiryHeight:effects.expiryHeight,lockTime:effects.lockTime,privateReturnPolicyVerified:effects.privateReturnPolicyVerified,shieldedAmountReturningToYou:output.receivedZatoshis+' zatoshis',yourShieldedRecipient:output.recipient,shieldedValueBalanceZatoshis:effects.fee,actions:effects.actions},null,2));
   console.log('The amount and recipient above were decrypted locally from the proposed transaction. Check your loan terms too. This receipt grants this exact job fifteen minutes; it cannot bypass chain, repayment, destination or fee checks, or broadcast.');
   const phrase=`APPROVE ${j.digest.slice(0,12)}`;await confirmLocal(`Type ${phrase} to approve, or anything else to reject: `,phrase);if(JSON.stringify({draft:JSON.parse((await privateRead(join(roleHome,`draft-${job}.json`),2_000_000)).toString()),receiver:JSON.parse((await privateRead(join(roleHome,'receiver.json'))).toString())})!==privateReviewHash)throw new Error('Private review changed');await approveContext(roleHome,job,home,identity,statement);console.log('Exact job approved locally for fifteen minutes. No transaction was broadcast.');
  }finally{identity.destroy();}
 }finally{password.fill(0);}
}
void main().catch(()=>{console.error('Companion operation stopped. Check the local command, backup and password; existing keys, transactions and nonce journals were not replaced.');process.exitCode=1;});
