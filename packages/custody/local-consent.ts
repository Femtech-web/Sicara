/** Exact-job local consent supplements chain/payout admission; it never replaces it. */
import {createPublicKey,randomBytes,verify} from 'node:crypto';
import {join} from 'node:path';
import {readdir} from 'node:fs/promises';
import {privateRead,privateSave,privateDirectory,requireBackup,sha256,type LocalIdentity} from './companion-vault';
type Binding={version:1;id:string;publicKey:string;fingerprint:string;roleHash:string};
export async function bindCompanion(home:string,vault:string,identity:LocalIdentity){
 if(identity.mode!=='active')throw new Error('Restored profiles cannot sign');await requireBackup(vault,identity);
 const role=await privateRead(join(home,'role.json'));if(JSON.parse(role.toString()).role!=='client')throw new Error('Only client roles may bind');
 await privateSave(join(home,'companion-required.json'),JSON.stringify({version:1,id:randomBytes(16).toString('hex'),publicKey:identity.publicKey,fingerprint:identity.fingerprint,roleHash:sha256(role)} satisfies Binding));
}
async function context(home:string,job:string){
 if(!/^[a-f0-9]{32}$/.test(job))throw new Error('Invalid job');
 const b=JSON.parse((await privateRead(join(home,'companion-required.json'))).toString()) as Binding;
 if(Object.keys(b).sort().join(',')!=='fingerprint,id,publicKey,roleHash,version'||b.version!==1||!/^[a-f0-9]{32}$/.test(b.id)||!/^[a-f0-9]{64}$/.test(b.roleHash)||!/^302a300506032b6570032100[a-f0-9]{64}$/.test(b.publicKey)||sha256(Buffer.from(b.publicKey,'hex'))!==b.fingerprint||sha256(await privateRead(join(home,'role.json')))!==b.roleHash)throw new Error('Companion binding changed');
 const bytes=await privateRead(join(home,'jobs',`${job}.json`),2_000_000),j=JSON.parse(bytes.toString());
 if(j.id!==job||!['offline-fixture','testnet-default','testnet-paid-return','testnet-escrow-paid'].includes(j.mode)||!/^[a-f0-9]{64}$/.test(j.digest))throw new Error('Invalid consent job');
 let policy=Buffer.alloc(0);try{policy=await privateRead(join(home,'policies',`${job}.json`));}catch(e){if(j.mode!=='offline-fixture'||(e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 return {binding:b,job:j,statement:{version:1,scope:'sicara-local-signing-consent',network:'zcash-testnet',binding:b.id,roleHash:b.roleHash,job,mode:j.mode,digest:j.digest,jobHash:sha256(bytes),policyHash:sha256(policy)}};
}
export async function reviewContext(home:string,job:string){return context(home,job);}
export async function approveContext(home:string,job:string,vault:string,identity:LocalIdentity,expected:Buffer,now=Date.now()){
 if(identity.mode==='recovery-only'){await (await import('./loan-journal')).assertJournalReady((await import('node:path')).dirname(home),identity);}else await requireBackup(vault,identity);
 const c=await context(home,job);if(c.binding.fingerprint!==identity.fingerprint||!Buffer.from(JSON.stringify(c.statement)).equals(expected))throw new Error('Review changed');
 const message=Buffer.from(JSON.stringify({...c.statement,approvedAt:now,expiresAt:now+900_000,...(identity.mode==='recovery-only'?{recovery:true}:{})}));
 const dir=join(home,'consents',job);await privateDirectory(dir);await privateSave(join(dir,`${randomBytes(16).toString('hex')}.json`),JSON.stringify({message:message.toString('hex'),signature:identity.mode==='recovery-only'?identity.recoverySign(message):identity.sign(message)}));
}
export async function assertLocalConsent(home:string,job:string,now=Date.now()){
 try{await privateRead(join(home,'companion-required.json'));}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e;}
 const c=await context(home,job),key=createPublicKey({key:Buffer.from(c.binding.publicKey,'hex'),format:'der',type:'spki'});
 const dir=join(home,'consents',job),files=await readdir(dir);if(files.length>1000)throw new Error('Consent history too large');
 for(const file of files){
  if(!/^[a-f0-9]{32}\.json$/.test(file))throw new Error('Invalid consent record');
  const v=JSON.parse((await privateRead(join(dir,file))).toString());if(typeof v.message!=='string'||!/^([a-f0-9]{2})+$/.test(v.message)||typeof v.signature!=='string'||!/^[a-f0-9]{128}$/.test(v.signature))continue;
  const message=Buffer.from(v.message,'hex'),decoded=JSON.parse(message.toString());if(decoded.recovery===true){await privateRead(join(home,'enrolled-client.json'));await privateRead(join((await import('node:path')).dirname(home),'restored.json'));}
  if(!verify(null,decoded.recovery===true?Buffer.concat([Buffer.from('sicara-recovery-only-v1:'),message]):message,key,Buffer.from(v.signature,'hex')))continue;
  const {approvedAt,expiresAt,recovery,...statement}=decoded;if(recovery!==undefined&&recovery!==true)continue;
  if(JSON.stringify(statement)===JSON.stringify(c.statement)&&Number.isSafeInteger(approvedAt)&&Number.isSafeInteger(expiresAt)&&approvedAt<=now&&expiresAt===approvedAt+900_000&&now<expiresAt)return;
 }
 throw new Error('Local transaction approval required');
}
