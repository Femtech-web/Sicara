/** Participant-local DKG adapter. Broker-visible round-two messages are encrypted. */
import {createHash,createPrivateKey,createPublicKey,diffieHellman,hkdfSync,createCipheriv,createDecipheriv,randomBytes,verify} from 'node:crypto';
import {sensitiveNative} from '../shared/sensitive-native';
import {join} from 'node:path';
import {mkdir,rmdir} from 'node:fs/promises';
import {privateDirectory,privateRead,privateSave,sha256,type LocalIdentity} from './companion-vault';
import {readRecord,saveRecord} from './sealed-record';
export type Role='client'|'cosigner'|'lender';
const ids={client:1,cosigner:2,lender:3} as const;
export const roles:Role[]=['client','cosigner','lender'];
export type Participant={role:Role;identity:string;transport:string};
export type Enrollment={version:1;loan:string;network:'zcash-testnet';purpose:'custody'|'escrow';participants:Participant[]};
export type Packet={body:string;signature:string};
type Message={version:1;context:string;stage:'one'|'two'|'complete';sender:Role;recipient:Role|'all';payload:string};
type Saved={requestHash:string;native:Record<string,unknown>;messages:Packet[]};
function transport(identity:LocalIdentity){const seed=createHash('sha256').update('sicara-dkg-transport-v1').update(identity.seed).digest(),der=Buffer.concat([Buffer.from('302e020100300506032b656e04220420','hex'),seed]);try{return createPrivateKey({key:der,format:'der',type:'pkcs8'});}finally{seed.fill(0);der.fill(0);}}
export function participant(identity:LocalIdentity,role:Role):Participant{return {role,identity:identity.publicKey,transport:createPublicKey(transport(identity)).export({type:'spki',format:'der'}).toString('hex')};}
export function enrollmentContext(e:Enrollment){
 if(!e||Object.keys(e).sort().join(',')!=='loan,network,participants,purpose,version'||e.version!==1||!/^[a-f0-9]{32}$/.test(e.loan)||e.network!=='zcash-testnet'||!['custody','escrow'].includes(e.purpose)||e.participants.length!==3)throw new Error('Invalid enrollment');
 const seen=new Set<string>();for(const [i,p]of e.participants.entries()){if(Object.keys(p).sort().join(',')!=='identity,role,transport'||p.role!==roles[i]||!/^302a300506032b6570032100[a-f0-9]{64}$/.test(p.identity)||!/^302a300506032b656e032100[a-f0-9]{64}$/.test(p.transport)||seen.has(p.identity)||seen.has(p.transport))throw new Error('Invalid participant roster');seen.add(p.identity);seen.add(p.transport);}
 return sha256(JSON.stringify(e));
}
function own(e:Enrollment,role:Role,identity:LocalIdentity){enrollmentContext(e);if(JSON.stringify(e.participants[ids[role]-1])!==JSON.stringify(participant(identity,role)))throw new Error('Wrong local identity');}
function packet(identity:LocalIdentity,message:Message):Packet{const body=JSON.stringify(message);return {body,signature:identity.sign(Buffer.from(body))};}
function message(e:Enrollment,packet:Packet,stage:Message['stage'],recipient:Message['recipient']):Message{
 if(!packet||Object.keys(packet).sort().join(',')!=='body,signature'||typeof packet.body!=='string'||packet.body.length>10000||!/^[a-f0-9]{128}$/.test(packet.signature))throw new Error('Invalid exchange packet');const m=JSON.parse(packet.body) as Message;
 if(Object.keys(m).sort().join(',')!=='context,payload,recipient,sender,stage,version'||m.version!==1||m.context!==enrollmentContext(e)||m.stage!==stage||m.recipient!==recipient||!roles.includes(m.sender)||typeof m.payload!=='string')throw new Error('Exchange context mismatch');
 const key=createPublicKey({key:Buffer.from(e.participants[ids[m.sender]-1].identity,'hex'),format:'der',type:'spki'});if(!verify(null,Buffer.from(packet.body),key,Buffer.from(packet.signature,'hex')))throw new Error('Exchange signature rejected');return m;
}
function channel(identity:LocalIdentity,e:Enrollment,from:Role,to:Role){const peer=from===e.participants.find(p=>p.identity===identity.publicKey)?.role?to:from;const shared=diffieHellman({privateKey:transport(identity),publicKey:createPublicKey({key:Buffer.from(e.participants[ids[peer]-1].transport,'hex'),format:'der',type:'spki'})});try{return Buffer.from(hkdfSync('sha256',shared,Buffer.from(enrollmentContext(e)),Buffer.from(`sicara-dkg-two:${from}:${to}`),32));}finally{shared.fill(0);}}
function encrypt(identity:LocalIdentity,e:Enrollment,from:Role,to:Role,value:string){const k=channel(identity,e,from,to),iv=randomBytes(12),c=createCipheriv('aes-256-gcm',k,iv);try{c.setAAD(Buffer.from(enrollmentContext(e)));const bytes=Buffer.concat([c.update(value),c.final()]);return Buffer.concat([iv,c.getAuthTag(),bytes]).toString('hex');}finally{k.fill(0);}}
function decrypt(identity:LocalIdentity,e:Enrollment,from:Role,to:Role,value:string){if(!/^([a-f0-9]{2})+$/.test(value)||value.length<60||value.length>10000)throw new Error('Invalid DKG ciphertext');const bytes=Buffer.from(value,'hex'),k=channel(identity,e,from,to);try{const d=createDecipheriv('aes-256-gcm',k,bytes.subarray(0,12));d.setAAD(Buffer.from(enrollmentContext(e)));d.setAuthTag(bytes.subarray(12,28));return Buffer.concat([d.update(bytes.subarray(28)),d.final()]).toString();}finally{k.fill(0);}}
export const sealForPeer=(identity:LocalIdentity,e:Enrollment,from:Role,to:Role,value:string)=>encrypt(identity,e,from,to,value);
export const openFromPeer=(identity:LocalIdentity,e:Enrollment,from:Role,to:Role,value:string)=>decrypt(identity,e,from,to,value);
// This sensitive adapter is deliberately separate from public-only nativeCall.
async function nativeDkg(binary:string,request:unknown){return sensitiveNative(binary,['--companion-dkg'],request);}
export async function enrollmentStep(home:string,binary:string,e:Enrollment,role:Role,identity:LocalIdentity,stage:'start'|'exchange'|'finish',incoming:Packet[]=[]){
 if(identity.mode!=='active')throw new Error('Restored roots cannot enroll');own(e,role,identity);const context=enrollmentContext(e);await privateDirectory(home);
 const pin=join(home,'enrollment.json');try{await privateSave(pin,JSON.stringify(e));}catch(err){if((err as NodeJS.ErrnoException).code!=='EEXIST'||!(await privateRead(pin)).equals(Buffer.from(JSON.stringify(e))))throw err;}
 const lock=join(home,'operation.lock');await mkdir(lock,{mode:0o700});
 try{
  const requestHash=sha256(JSON.stringify({stage,incoming})),path=join(home,`${stage}.sealed`);try{const cached=await readRecord<Saved>(path,identity,context+stage);if(cached.requestHash!==requestHash)throw new Error('Enrollment retry changed');return {messages:cached.messages,...(stage==='finish'?{group:cached.native.group,custodyKey:cached.native.custodyKey}:{})};}catch(err){if((err as NodeJS.ErrnoException).code!=='ENOENT')throw err;}
  const intent=join(home,`${stage}.intent`);await privateSave(intent,requestHash); // incomplete work burns this enrollment, never regenerate secrets
  const request:Record<string,unknown>={stage,role:ids[role],context};
  const peers=roles.filter(r=>r!==role),messages:Packet[]=[];
  if(stage==='start'){if(incoming.length)throw new Error('Unexpected first-round input');}
  else{
   const previous=await readRecord<Saved>(join(home,`${stage==='exchange'?'start':'exchange'}.sealed`),identity,context+(stage==='exchange'?'start':'exchange'));request.state=previous.native.state;
   const decoded=incoming.map(p=>message(e,p,stage==='exchange'?'one':'two',stage==='exchange'?'all':role));if(decoded.length!==2||new Set(decoded.map(m=>m.sender)).size!==2||decoded.some(m=>!peers.includes(m.sender)))throw new Error('Missing or duplicate DKG peers');
   request[stage==='exchange'?'roundOne':'roundTwo']=Object.fromEntries(decoded.map(m=>[ids[m.sender],stage==='exchange'?m.payload:decrypt(identity,e,m.sender,role,m.payload)]));
   if(stage==='finish'&&role==='client')request.clientSeed=identity.seed.toString('hex');
  }
  const result=await nativeDkg(binary,request);
  if(stage==='start')messages.push(packet(identity,{version:1,context,stage:'one',sender:role,recipient:'all',payload:String(result.roundOne)}));
  if(stage==='exchange')for(const to of peers)messages.push(packet(identity,{version:1,context,stage:'two',sender:role,recipient:to,payload:encrypt(identity,e,role,to,(result.roundTwo as Record<string,string>)[String(ids[to])])}));
  if(stage==='finish'&&(typeof result.keyPackage!=='string'||typeof result.group!=='string'||typeof result.custodyKey!=='string'||!/^[a-f0-9]{64}$/.test(result.custodyKey)))throw new Error('Invalid enrolled result');
  if(stage==='finish')messages.push(packet(identity,{version:1,context,stage:'complete',sender:role,recipient:'all',payload:JSON.stringify({group:result.group,custodyKey:result.custodyKey})}));
  await saveRecord(path,identity,context+stage,{requestHash,native:result,messages} satisfies Saved);
  return {messages,...(stage==='finish'?{group:result.group,custodyKey:result.custodyKey}:{})};
 }finally{await rmdir(lock);}
}
export async function enrolledRole(home:string,identity:LocalIdentity){const e=JSON.parse((await privateRead(join(home,'enrollment.json'))).toString()) as Enrollment,role=e.participants.find(p=>p.identity===identity.publicKey)?.role;if(!role)throw new Error('Not enrolled');own(e,role,identity);const value=await readRecord<Saved>(join(home,'finish.sealed'),identity,enrollmentContext(e)+'finish');return {enrollment:e,role,material:value.native};}

export async function confirmEnrollment(home:string,identity:LocalIdentity,packets:Packet[]){
 const r=await enrolledRole(home,identity);if(identity.mode!=='active')throw new Error('Active enrollment required');
 const messages=packets.map(p=>message(r.enrollment,p,'complete','all'));
 if(messages.length!==3||new Set(messages.map(m=>m.sender)).size!==3||messages.some(m=>m.payload!==JSON.stringify({group:r.material.group,custodyKey:r.material.custodyKey})))throw new Error('Participants did not agree on the same group');
 const bytes=Buffer.from(JSON.stringify(packets));try{await privateSave(join(home,'group-agreement.json'),bytes);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||!(await privateRead(join(home,'group-agreement.json'))).equals(bytes))throw e;}
 return {state:'all-three-participants-confirmed-group',custodyKey:r.material.custodyKey,publicDepositsEnabled:false};
}
export async function checkEnrollmentAgreement(home:string,identity:LocalIdentity){
 const packets=JSON.parse((await privateRead(join(home,'group-agreement.json'))).toString()) as Packet[];
 const r=await enrolledRole(home,identity),messages=packets.map(p=>message(r.enrollment,p,'complete','all'));
 if(messages.length!==3||new Set(messages.map(m=>m.sender)).size!==3||messages.some(m=>m.payload!==JSON.stringify({group:r.material.group,custodyKey:r.material.custodyKey})))throw new Error('Enrollment group agreement changed');
}
