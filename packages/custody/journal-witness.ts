/** Append-only checkpoint witness. Deploy each peer under separate administration
 * before claiming independence. Missing/torn records never reset a head. */
import {createServer} from 'node:http';
import {createPublicKey,verify,randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {readdir,mkdir,rmdir} from 'node:fs/promises';
import {privateDirectory,privateRead,privateSave,sha256,type LocalIdentity} from './companion-vault';
export type WitnessPin={url:string;publicKey:string};
export type Head={sequence:number;hash:string;operation:string;pending:boolean};
type Request={version:1;recovery:boolean;context:string;owner:string;action:'init'|'status'|'begin'|'finish';sequence:number;hash:string;operation:string;challenge:string};
const hash=(s:unknown)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const publicKey=(hex:string)=>createPublicKey({key:Buffer.from(hex,'hex'),format:'der',type:'spki'});
async function record(path:string,value:unknown){const bytes=Buffer.from(JSON.stringify(value));try{await privateSave(path,bytes);}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||!(await privateRead(path)).equals(bytes))throw e;}}
async function head(home:string):Promise<Head>{
 const names=await readdir(home),commits=names.filter(f=>/^\d{8}\.commit$/.test(f)).sort();if(!commits.length)throw new Error('Witness not initialized');
 let current:Head|undefined;for(const file of commits){const v=JSON.parse((await privateRead(join(home,file))).toString());if(!hash(v.hash)||!hash(v.operation)||v.pending!==false||v.sequence!==(current?current.sequence+1:0)||file!==`${String(v.sequence).padStart(8,'0')}.commit`)throw new Error('Witness history changed');if(current){const intent=JSON.parse((await privateRead(join(home,`${String(v.sequence).padStart(8,'0')}.intent`))).toString());if(intent.hash!==current.hash||intent.operation!==v.operation||intent.sequence!==v.sequence)throw new Error('Witness predecessor changed');}current=v;}
 const next=`${String(current!.sequence+1).padStart(8,'0')}.intent`;if(names.includes(next)){const v=JSON.parse((await privateRead(join(home,next))).toString());if(v.hash!==current!.hash||v.sequence!==current!.sequence+1||!hash(v.operation))throw new Error('Pending checkpoint invalid');return {...v,pending:true};}
 if(names.some(n=>/^\d{8}\.intent$/.test(n)&&Number(n.slice(0,8))>current!.sequence))throw new Error('Witness journal gap');return current!;
}
export async function witnessAction(home:string,r:Request):Promise<Head>{
 await privateDirectory(home);const lock=join(home,'request.lock');await mkdir(lock,{mode:0o700});try{
  const names=await readdir(home);
  if(r.action==='init'){
   if(r.sequence!==0||!hash(r.hash)||r.operation!==sha256('initial:'+r.context))throw new Error('Invalid first checkpoint');
   if(names.some(n=>n!== 'request.lock')){const current=await head(home);if(current.sequence!==0||current.hash!==r.hash||current.pending)throw new Error('Checkpoint already exists');return current;}
   const h={sequence:0,hash:r.hash,operation:r.operation,pending:false};await privateSave(join(home,'00000000.commit'),JSON.stringify(h));return h;
  }
  const current=await head(home);if(r.action==='status')return current;
  if(r.action==='begin'){
   if(current.pending){if(current.sequence!==r.sequence||current.hash!==r.hash||current.operation!==r.operation)throw new Error('Another checkpoint is pending');return current;}
   if(r.sequence!==current.sequence+1||r.hash!==current.hash)throw new Error('Stale client journal');const h={sequence:r.sequence,hash:r.hash,operation:r.operation,pending:true};await record(join(home,`${String(r.sequence).padStart(8,'0')}.intent`),h);return h;
  }
  if(r.action==='finish'){
   if(!current.pending){if(current.sequence!==r.sequence||current.hash!==r.hash||current.operation!==r.operation)throw new Error('Unknown completion');return current;}
   if(current.sequence!==r.sequence||current.operation!==r.operation)throw new Error('Completion differs from reservation');const h={sequence:r.sequence,hash:r.hash,operation:r.operation,pending:false};await record(join(home,`${String(r.sequence).padStart(8,'0')}.commit`),h);return h;
  }
  throw new Error('Unsupported witness action');
 }finally{await rmdir(lock);}
}
export function witnessServer(home:string,context:string,owner:string,identity:LocalIdentity){
 if(!hash(context)||!/^302a300506032b6570032100[a-f0-9]{64}$/.test(owner))throw new Error('Invalid witness pin');
 return createServer(async(req,res)=>{const reply=(status:number,v:unknown)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(v));};
  if(!/^127\.0\.0\.1:\d+$/.test(req.headers.host??'')||req.headers.origin||req.method!=='POST'||req.url!=='/checkpoint'||req.headers['content-type']!=='application/json')return reply(403,{error:'Witness access denied'});
  try{let bytes='';for await(const chunk of req){bytes+=chunk;if(bytes.length>4096)throw new Error();}const p=JSON.parse(bytes);if(Object.keys(p).sort().join(',')!=='body,signature'||typeof p.body!=='string'||typeof p.signature!=='string'||!/^[a-f0-9]{128}$/.test(p.signature))throw new Error();
   const r=JSON.parse(p.body) as Request;if(typeof r.recovery!=='boolean'||!verify(null,r.recovery?Buffer.concat([Buffer.from('sicara-recovery-only-v1:'),Buffer.from(p.body)]):Buffer.from(p.body),publicKey(owner),Buffer.from(p.signature,'hex')))throw new Error();
   if(Object.keys(r).sort().join(',')!=='action,challenge,context,hash,operation,owner,recovery,sequence,version'||r.version!==1||r.owner!==owner||r.context!==context||!hash(r.challenge)||!hash(r.hash)||!hash(r.operation)||!Number.isSafeInteger(r.sequence)||r.sequence<0||r.sequence>99999999)throw new Error();
   const h=await witnessAction(home,r),body=JSON.stringify({version:1,context,owner,challenge:r.challenge,head:h});return reply(200,{body,signature:identity.sign(Buffer.from(body))});
  }catch{return reply(409,{error:'Checkpoint rejected; preserve witness records'});}
 });
}
export async function checkpoint(pin:WitnessPin,context:string,identity:LocalIdentity,action:Request['action'],h:Pick<Head,'sequence'|'hash'|'operation'>):Promise<Head>{
 const u=new URL(pin.url);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.pathname!=='/'||u.username||u.password||u.search||u.hash)throw new Error('Only explicitly pinned local witnesses are supported');
 const challenge=sha256(Buffer.concat([Buffer.from(String(Date.now())),randomBytes(32)])),request:Request={version:1,recovery:identity.mode==='recovery-only',context,owner:identity.publicKey,action,sequence:h.sequence,hash:h.hash,operation:h.operation,challenge},body=JSON.stringify(request);
 const r=await fetch(new URL('/checkpoint',u),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({body,signature:identity.mode==='recovery-only'?identity.recoverySign(Buffer.from(body)):identity.sign(Buffer.from(body))}),signal:AbortSignal.timeout(10000),redirect:'error'});if(!r.ok)throw new Error('Witness unavailable or checkpoint rejected');const bytes=await r.text();if(bytes.length>4096)throw new Error('Oversized witness response');const p=JSON.parse(bytes);if(typeof p.body!=='string'||!verify(null,Buffer.from(p.body),publicKey(pin.publicKey),Buffer.from(p.signature,'hex')))throw new Error('Witness signature rejected');const v=JSON.parse(p.body);if(v.version!==1||v.context!==context||v.owner!==identity.publicKey||v.challenge!==challenge||Object.keys(v).sort().join(',')!=='challenge,context,head,owner,version'||!v.head||Object.keys(v.head).sort().join(',')!=='hash,operation,pending,sequence'||!hash(v.head.hash)||!hash(v.head.operation)||typeof v.head.pending!=='boolean'||!Number.isSafeInteger(v.head.sequence))throw new Error('Witness reply mismatch');return v.head;
}
