/** Fresh peer checkpoints are mandatory for every enrolled signing mutation.
 * Restoring an exact snapshot is permitted; stale, partial and uncertain state halts. */
import {join,relative} from 'node:path';
import {mkdir,readdir,lstat,rename,rmdir} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {privateDirectory,privateRead,privateSave,sha256,type LocalIdentity} from './companion-vault';
import {checkpoint,type WitnessPin,type Head} from './journal-witness';
import {enrollmentContext,type Enrollment} from './enrollment';
import {sealRecord,openRecord,saveRecord,readRecord} from './sealed-record';
type Guard={version:1;context:string;owner:string;witnesses:[WitnessPin,WitnessPin]};
type Files=Record<string,string>;
const excluded=new Set(['runtime.lock','journal-head.json','restored.json','consents','runtime-operations']);
async function files(home:string):Promise<Files>{
 const all:Files=Object.create(null);let total=0;
 async function visit(path:string){for(const name of (await readdir(path)).sort()){const rel=relative(home,join(path,name));if(name==='consents'||!rel.includes('/')&&excluded.has(name))continue;const p=join(path,name),s=await lstat(p);if(s.isSymbolicLink()||s.mode&0o077)throw new Error('Unsafe signing tree');if(s.isDirectory())await visit(p);else{const b=await privateRead(p,2_000_000);total+=b.length;if(total>6_000_000||Object.keys(all).length>=1000)throw new Error('Signing backup bound exceeded');all[rel]=b.toString('hex');}}}
 await visit(home);return all;
}
function digest(all:Files){return sha256(JSON.stringify(Object.entries(all).sort(([a],[b])=>a<b?-1:a>b?1:0)));}
async function guard(home:string,identity:LocalIdentity){const g=JSON.parse((await privateRead(join(home,'journal-guard.json'))).toString()) as Guard;
 if(Object.keys(g).sort().join(',')!=='context,owner,version,witnesses'||g.version!==1||g.owner!==identity.publicKey||!/^[a-f0-9]{64}$/.test(g.context)||!Array.isArray(g.witnesses)||g.witnesses.length!==2||g.witnesses.some(p=>Object.keys(p).sort().join(',')!=='publicKey,url'||!/^302a300506032b6570032100[a-f0-9]{64}$/.test(p.publicKey)||p.publicKey===identity.publicKey)||g.witnesses[0].publicKey===g.witnesses[1].publicKey||g.witnesses[0].url===g.witnesses[1].url)throw new Error('Invalid journal witness configuration');const e=JSON.parse((await privateRead(join(home,'enrollment.json'))).toString()) as Enrollment;if(enrollmentContext(e)!==g.context||!e.participants.some(p=>p.identity===identity.publicKey)||JSON.stringify(e.participants.filter(p=>p.identity!==identity.publicKey).map(p=>p.identity).sort())!==JSON.stringify(g.witnesses.map(p=>p.publicKey).sort()))throw new Error('Witnesses differ from enrolled participants');return g;
}
async function localHead(home:string):Promise<Head>{const h=JSON.parse((await privateRead(join(home,'journal-head.json'))).toString());if(h.pending!==false||!Number.isSafeInteger(h.sequence)||h.sequence<0||!/^[a-f0-9]{64}$/.test(h.hash)||!/^[a-f0-9]{64}$/.test(h.operation)||Object.keys(h).sort().join(',')!=='hash,operation,pending,sequence')throw new Error('Invalid local journal head');return h;}
async function setHead(home:string,h:Head){const p=join(home,`head-${randomBytes(16).toString('hex')}.tmp`);await privateSave(p,JSON.stringify(h));await rename(p,join(home,'journal-head.json'));const f=await (await import('node:fs/promises')).open(home,'r');try{await f.sync();}finally{await f.close();}}
async function agree(g:Guard,identity:LocalIdentity,h:Head,action:'init'|'status'|'begin'|'finish'){
 // Sequential reservations intentionally fail closed after partial peer failure.
 const a=await checkpoint(g.witnesses[0],g.context,identity,action,h),b=await checkpoint(g.witnesses[1],g.context,identity,action,h);
 if(JSON.stringify(a)!==JSON.stringify(b))throw new Error('Witnesses disagree');return a;
}
export async function initializeJournal(home:string,identity:LocalIdentity,context:string,witnesses:[WitnessPin,WitnessPin]){
 if(identity.mode!=='active')throw new Error('Active local enrollment required');const g:Guard={version:1,context,owner:identity.publicKey,witnesses};await privateSave(join(home,'journal-guard.json'),JSON.stringify(g));await guard(home,identity);
 const h:Head={sequence:0,hash:digest(await files(home)),operation:sha256('initial:'+context),pending:false};const verified=await agree(g,identity,h,'init');if(JSON.stringify(verified)!==JSON.stringify(h))throw new Error('Initial checkpoint mismatch');await privateSave(join(home,'journal-head.json'),JSON.stringify(h));
}
export async function assertJournalReady(home:string,identity:LocalIdentity){
 const g=await guard(home,identity),h=await localHead(home);if(identity.mode==='recovery-only'){const r=JSON.parse((await privateRead(join(home,'restored.json'))).toString());if(r.context!==g.context||r.owner!==identity.publicKey)throw new Error('Recovery was not checked');}
 if(digest(await files(home))!==h.hash)throw new Error('Local signing state changed or rolled back');const fresh=await agree(g,identity,h,'status');if(fresh.pending||JSON.stringify(fresh)!==JSON.stringify(h))throw new Error('Stale or uncertain signing backup');return {guard:g,head:h};
}
export async function journalOperation<T>(home:string,identity:LocalIdentity,request:unknown,operation:()=>Promise<T>):Promise<T>{
 const lock=join(home,'runtime.lock');await mkdir(lock,{mode:0o700});try{
  const {guard:g,head:h}=await assertJournalReady(home,identity),id=sha256(JSON.stringify({sequence:h.sequence+1,request}));
  const operations=join(home,'runtime-operations');await privateDirectory(operations);const receipt=join(operations,`${String(h.sequence+1).padStart(8,'0')}.sealed`);
  const reserved=await agree(g,identity,{sequence:h.sequence+1,hash:h.hash,operation:id,pending:true},'begin');if(!reserved.pending||reserved.sequence!==h.sequence+1||reserved.operation!==id)throw new Error('Checkpoint not reserved');
  const result=await operation();const next:Head={sequence:h.sequence+1,hash:digest(await files(home)),operation:id,pending:false};await saveRecord(receipt,identity,g.context+':operation:'+next.sequence,{previous:h,next,result});const confirmed=await agree(g,identity,next,'finish');if(JSON.stringify(confirmed)!==JSON.stringify(next))throw new Error('Checkpoint commit mismatch');await setHead(home,next);return result;
 }finally{await rmdir(lock);}
}
export async function backupLoan(home:string,destination:string,identity:LocalIdentity){
 const lock=join(home,'runtime.lock');await mkdir(lock,{mode:0o700});try{const {guard:g,head:h}=await assertJournalReady(home,identity);const all=await files(home);if(digest(all)!==h.hash)throw new Error('Signing tree changed during backup');const bytes=sealRecord(identity,'sicara-loan-backup-v1:'+identity.fingerprint,{version:1,guard:g,head:h,files:all});await privateSave(destination,bytes);const saved=openRecord(identity,'sicara-loan-backup-v1:'+identity.fingerprint,await privateRead(destination,32_000_000));if(JSON.stringify(saved)!==JSON.stringify({version:1,guard:g,head:h,files:all}))throw new Error('Loan backup verification failed');return {sequence:h.sequence,hash:h.hash};}finally{await rmdir(lock);}
}
export async function restoreLoan(destination:string,backup:string,identity:LocalIdentity){
 const value=openRecord(identity,'sicara-loan-backup-v1:'+identity.fingerprint,await privateRead(backup,32_000_000)) as {version:number;guard:Guard;head:Head;files:Files};
 if(!value||Object.keys(value).sort().join(',')!=='files,guard,head,version'||value.version!==1||value.guard.owner!==identity.publicKey||value.head.pending!==false||value.head.hash!==digest(value.files))throw new Error('Invalid loan backup');
 const entries=Object.entries(value.files);if(entries.length>1000||entries.some(([p,b])=>!p||p.startsWith('/')||p.includes('\\')||p.includes('\0')||p.split('/').some(v=>!v||v==='.'||v==='..'||v==='__proto__'||v==='prototype'||v==='constructor')||excluded.has(p.split('/')[0])||!/^([a-f0-9]{2})+$/.test(b))||!value.files['journal-guard.json']||Buffer.from(value.files['journal-guard.json'],'hex').toString()!==JSON.stringify(value.guard))throw new Error('Invalid snapshot paths');
 // Validate the saved pins with the same parser before contacting them.
 await privateDirectory(join(destination,'..'));await mkdir(destination,{mode:0o700});
 try{
  // A rejected restore leaves a non-signing directory as evidence, never overwrites it.
  if(!value.files['enrollment.json'])throw new Error('Missing enrollment snapshot');await privateSave(join(destination,'enrollment.json'),Buffer.from(value.files['enrollment.json'],'hex'));await privateSave(join(destination,'journal-guard.json'),JSON.stringify(value.guard));const g=await guard(destination,identity);
  const fresh=await agree(g,identity,value.head,'status');if(fresh.pending||JSON.stringify(fresh)!==JSON.stringify(value.head))throw new Error('Backup is stale or witness outcome unknown');
  for(const [p,bytes]of entries){if(p==='journal-guard.json'||p==='enrollment.json')continue;await privateDirectory(join(destination,...p.split('/').slice(0,-1)));await privateSave(join(destination,p),Buffer.from(bytes,'hex'));}
  await privateSave(join(destination,'journal-head.json'),JSON.stringify(value.head));await privateSave(join(destination,'restored.json'),JSON.stringify({context:g.context,owner:identity.publicKey,verifiedSequence:fresh.sequence}));await assertJournalReady(destination,identity);return {sequence:fresh.sequence,hash:fresh.hash};
 }catch{throw new Error('Loan recovery blocked; retain latest witness and signing records');}
}


/** Finish only a completed, durably recorded mutation; never rerun its signer. */
export async function reconcileJournal(home:string,identity:LocalIdentity){
 const lock=join(home,'runtime.lock');await mkdir(lock,{mode:0o700});try{
  const g=await guard(home,identity),h=await localHead(home),r=await readRecord<{previous:Head;next:Head;result:unknown}>(join(home,'runtime-operations',`${String(h.sequence+1).padStart(8,'0')}.sealed`),identity,g.context+':operation:'+(h.sequence+1));
  if(!r||Object.keys(r).sort().join(',')!=='next,previous,result'||JSON.stringify(r.previous)!==JSON.stringify(h)||r.next.sequence!==h.sequence+1||r.next.pending!==false||!/^[a-f0-9]{64}$/.test(r.next.operation)||digest(await files(home))!==r.next.hash)throw new Error('No exact completed operation to reconcile');
  for(const pin of g.witnesses){const observed=await checkpoint(pin,g.context,identity,'status',h);if(observed.sequence!==r.next.sequence||observed.operation!==r.next.operation||observed.hash!==(observed.pending?h.hash:r.next.hash))throw new Error('Witness cannot reconcile this exact operation');}
  const finished=await agree(g,identity,r.next,'finish');if(JSON.stringify(finished)!==JSON.stringify(r.next))throw new Error('Recovery checkpoint mismatch');await setHead(home,r.next);return {sequence:finished.sequence,state:'exact-operation-reconciled-without-resigning',publicDepositsEnabled:false};
 }finally{await rmdir(lock);}
}

/** At startup nothing else is running, so a finished operation whose last checkpoint was lost can
 * be completed. Anything less certain than reconcileJournal's checks stays blocked. */
export async function reconcileInterrupted(home:string,identity:LocalIdentity){
 let h:Head;try{h=await localHead(home);}catch{return false;}
 try{await privateRead(join(home,'runtime-operations',`${String(h.sequence+1).padStart(8,'0')}.sealed`));}catch{return closeInterruptedScan(home,identity);}
 await reconcileJournal(home,identity);return true;
}
/** A scan only reads the chain. One that died before writing anything leaves an open entry but
 * no effect, so it closes empty. Every other unfinished operation stays blocked. */
async function closeInterruptedScan(home:string,identity:LocalIdentity){
 const lock=join(home,'runtime.lock');await mkdir(lock,{mode:0o700});try{
  const g=await guard(home,identity),h=await localHead(home);if(digest(await files(home))!==h.hash)return false;
  const open=await agree(g,identity,h,'status');if(!open.pending||open.sequence!==h.sequence+1||open.hash!==h.hash)return false;
  const scans=['funding','default'].map(scenario=>sha256(JSON.stringify({sequence:open.sequence,request:{action:'native-loan-step',step:'scan',sending:false,extra:{scenario}}})));if(!scans.includes(open.operation))return false;
  const next:Head={...h,sequence:open.sequence,operation:open.operation,pending:false};
  await privateDirectory(join(home,'runtime-operations'));await saveRecord(join(home,'runtime-operations',`${String(next.sequence).padStart(8,'0')}.sealed`),identity,g.context+':operation:'+next.sequence,{previous:h,next,result:{interrupted:true}});
  const confirmed=await agree(g,identity,next,'finish');if(JSON.stringify(confirmed)!==JSON.stringify(next))throw new Error('Checkpoint commit mismatch');await setHead(home,next);return true;
 }finally{await rmdir(lock);}
}

/** An interrupted duplicate import has no uncertain signing outcome. Complete
 * only its exact pending reservation when the entire old tree is unchanged
 * and every imported byte already exists. Never use this for native rounds. */
export async function reconcileUnchangedLiveImport(home:string,identity:LocalIdentity,input:{job:Record<string,unknown>;policy:Record<string,unknown>;draft?:Record<string,unknown>;receiver?:Record<string,unknown>}){
 const lock=join(home,'runtime.lock');await mkdir(lock,{mode:0o700});try{
  const g=await guard(home,identity),h=await localHead(home),j=input.job;
  if(typeof j.id!=='string'||!/^[a-f0-9]{32}$/.test(j.id)||!['testnet-default','testnet-paid-return'].includes(String(j.mode))||input.policy.job!==j.id||input.policy.digest!==j.digest)throw new Error('Not a live import');
  const e=JSON.parse((await privateRead(join(home,'enrollment.json'))).toString()) as Enrollment,role=e.participants.find(p=>p.identity===identity.publicKey)?.role;
  if(role==='client'?(!input.draft||!input.receiver):(input.draft!==undefined||input.receiver!==undefined))throw new Error('Wrong import recipient');
  const expected:Record<string,unknown>={[`jobs/${j.id}.json`]:j,[`policies/${j.id}.json`]:input.policy,...(role==='client'?{[`draft-${j.id}.json`]:input.draft,'receiver.json':input.receiver}:{})};
  for(const [path,value]of Object.entries(expected))if(!(await privateRead(join(home,'signing',path),2_000_000)).equals(Buffer.from(JSON.stringify(value))))throw new Error('Import bytes differ');
  if(digest(await files(home))!==h.hash)throw new Error('Interrupted import changed state');
  const request={action:'import-live-job',job:j,policy:input.policy},operation=sha256(JSON.stringify({sequence:h.sequence+1,request}));
  for(const pin of g.witnesses){const observed=await checkpoint(pin,g.context,identity,'status',h);if(!observed.pending||observed.sequence!==h.sequence+1||observed.hash!==h.hash||observed.operation!==operation)throw new Error('Not the exact interrupted duplicate import');}
  const next:Head={...h,sequence:h.sequence+1,operation,pending:false},result={job:j.id,mode:j.mode,publicDepositsEnabled:false};
  await saveRecord(join(home,'runtime-operations',String(next.sequence).padStart(8,'0')+'.sealed'),identity,g.context+':operation:'+next.sequence,{previous:h,next,result});
  const confirmed=await agree(g,identity,next,'finish');if(JSON.stringify(confirmed)!==JSON.stringify(next))throw new Error('Import checkpoint commit mismatch');await setHead(home,next);
  return {state:'unchanged-import-reconciled-without-signing',sequence:next.sequence,publicDepositsEnabled:false};
 }finally{await rmdir(lock);}
}

/** Retry only the receipt observer, never a send or signing round. A failed
 * pre-confirmation observation can be resumed if it changed no saved bytes. */
export async function resumeUnchangedReturnObservation<T>(home:string,identity:LocalIdentity,observe:()=>Promise<T>){
 const lock=join(home,'runtime.lock');await mkdir(lock,{mode:0o700});try{
  const g=await guard(home,identity),h=await localHead(home);
  const request={action:'native-loan-step',step:'confirm-settled-release',sending:false,extra:{scenario:'default'}},operation=sha256(JSON.stringify({sequence:h.sequence+1,request}));
  if(digest(await files(home))!==h.hash)throw new Error('Observation changed saved state');
  for(const pin of g.witnesses){const observed=await checkpoint(pin,g.context,identity,'status',h);if(!observed.pending||observed.sequence!==h.sequence+1||observed.hash!==h.hash||observed.operation!==operation)throw new Error('Not the exact pending receipt observation');}
  const result=await observe(),next:Head={sequence:h.sequence+1,hash:digest(await files(home)),operation,pending:false};
  await saveRecord(join(home,'runtime-operations',String(next.sequence).padStart(8,'0')+'.sealed'),identity,g.context+':operation:'+next.sequence,{previous:h,next,result});
  const confirmed=await agree(g,identity,next,'finish');if(JSON.stringify(confirmed)!==JSON.stringify(next))throw new Error('Observation checkpoint commit mismatch');await setHead(home,next);return result;
 }finally{await rmdir(lock);}
}
