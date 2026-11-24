/** Trusted same-host test enrollment only. Never run in the ordinary app backend. */
import {readFile,mkdir,open} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import type {EscrowPolicy} from '../../../packages/signing/escrow-admission';
async function save(path:string,value:unknown){const bytes=JSON.stringify(value);try{const f=await open(path,'wx',0o600);try{await f.writeFile(bytes);await f.sync();}finally{await f.close();}}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||await readFile(path,'utf8')!==bytes)throw e;}}
export async function provisionEscrow(root:string,session:string,scenario:string,name:string,outcome:'paid'|'unpaid'){
 if(!/^[a-f0-9]{32}$/.test(session)||!['default','release','recovery'].includes(scenario)||!/^[a-z0-9-]{1,48}$/.test(name)||!['paid','unpaid'].includes(outcome))throw new Error('Invalid escrow enrollment');
 const source=join(root,'.local/isolated-live',session),original=join(root,'.local/private-loans',name),home=join(original,'escrow');
 const read=async(role:string,file:string)=>JSON.parse(await readFile(join(source,role,file),'utf8'));
 const group=await read('public',`${scenario}.json`),signed=await read('client',`${scenario}-signed-default.json`),binding=await read('public',`${scenario}-loan-binding.json`);
 const primary=outcome==='paid'?'client':'lender',draft=await read(primary,`${scenario}-${outcome==='paid'?'backup-refund':'unpaid-claim'}-draft.json`),anchor=await read(primary,`${scenario}-${outcome==='paid'?'backup-refund':'unpaid-claim'}-anchor.json`);
 if(group.network!=='zcash-testnet'||signed.frozen.custody_key!==group.custodyKey||binding.custodyKey!==`0x${group.custodyKey}`||draft.custodyKey!==group.escrowKey||draft.releaseCutoff!==0||anchor.height<signed.frozen.maturity)throw new Error('Escrow loan binding changed');
 const mode=outcome==='paid'?'testnet-escrow-paid':'testnet-escrow-unpaid',job=createHash('sha256').update(`sicara:${session}:${scenario}:${mode}:${draft.digest}`).digest('hex').slice(0,32);
 const escrowFvk=(await read('client',`${scenario}.json`)).escrowFvk;
 const policy:EscrowPolicy={version:1,job,mode,trust:'trusted-single-server-test-only',digest:draft.digest,nullifier:draft.nullifier,escrowKey:group.escrowKey,anchor:draft.anchor,anchorHeight:anchor.height,anchorHash:anchor.blockHash,transitionTxid:signed.txid,maturity:signed.frozen.maturity,escrowFvk,binding};
 for(const role of ['client','cosigner','lender'] as const){
  // Every role must have actually frozen this original loan in its own journal.
  const ownFrozen=JSON.parse(await readFile(join(original,role,'loan-decisions',`${group.custodyKey}.default`),'utf8'));
  const market=JSON.parse(await readFile(join(original,role,`market-${group.custodyKey}.json`),'utf8'));
  if(Object.keys(ownFrozen).sort().join(',')!==Object.keys(signed.frozen).sort().join(',')||Object.entries(ownFrozen).some(([k,v])=>signed.frozen[k]!==v)||Object.entries(market).some(([k,v])=>binding[k]!==v))throw new Error('Original role admission missing or changed');
  const target=join(home,role);await mkdir(join(target,'jobs'),{recursive:true,mode:0o700});await mkdir(join(target,'policies'),{recursive:true,mode:0o700});
  const own=await read(role,`${scenario}.json`);
  await save(join(target,'role.json'),{version:1,role,mode:'testnet-loan',keyPackage:own.escrowKeyPackage,group:group.escrowGroup});
  await save(join(target,'origin.json'),{custodyKey:binding.custodyKey,escrowKey:group.escrowKey,transitionTxid:signed.txid,maturity:signed.frozen.maturity,market});
  await save(join(target,'jobs',`${job}.json`),{version:1,id:job,mode,pczt:draft.redactedPczt,digest:draft.digest,nullifier:draft.nullifier,alpha:draft.alpha,custodyKey:draft.custodyKey,expiry:0,anchor:draft.anchor});
  await save(join(target,'policies',`${job}.json`),policy);
  try{await readFile(join(target,'http-token'));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;await save(join(target,'http-token'),randomBytes(32).toString('hex'));}
  if(role===primary){const receiver=await read(primary,outcome==='paid'?'funding.json':'recovery-receiver.json');await save(join(target,`draft-${job}.json`),draft);await save(join(target,'receiver.json'),{fvk:receiver.fvk});}
 }
 await save(join(home,`${outcome}-job.json`),{version:1,session,scenario,job,mode,primary,publicDepositsEnabled:false});
 return {job,mode,primary,publicDepositsEnabled:false,trustedSetup:'same-host-only'};
}
