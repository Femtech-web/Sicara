/** Context-bound encrypted records; root material never leaves the role process. */
import {createCipheriv,createDecipheriv,hkdfSync,randomBytes} from 'node:crypto';
import {privateRead,privateSave,type LocalIdentity} from './companion-vault';
function key(identity:LocalIdentity,context:string){return Buffer.from(hkdfSync('sha256',identity.seed,Buffer.from('sicara-role-storage-v1'),Buffer.from(context),32));}
export function sealRecord(identity:LocalIdentity,context:string,value:unknown){
 const k=key(identity,context),iv=randomBytes(12),c=createCipheriv('aes-256-gcm',k,iv);try{c.setAAD(Buffer.from(context));const ciphertext=Buffer.concat([c.update(JSON.stringify(value)),c.final()]);return Buffer.from(JSON.stringify({version:1,iv:iv.toString('hex'),tag:c.getAuthTag().toString('hex'),ciphertext:ciphertext.toString('hex')}));}finally{k.fill(0);}
}
export function openRecord(identity:LocalIdentity,context:string,bytes:Buffer):unknown{
 if(bytes.length>32_000_000)throw new Error('Oversized encrypted record');const v=JSON.parse(bytes.toString());
 if(!v||Object.keys(v).sort().join(',')!=='ciphertext,iv,tag,version'||v.version!==1||![[v.iv,24],[v.tag,32]].every(([s,n])=>typeof s==='string'&&s.length===n&&/^[a-f0-9]+$/.test(s))||typeof v.ciphertext!=='string'||!/^([a-f0-9]{2})+$/.test(v.ciphertext))throw new Error('Invalid encrypted record');
 const k=key(identity,context);try{const d=createDecipheriv('aes-256-gcm',k,Buffer.from(v.iv,'hex'));d.setAAD(Buffer.from(context));d.setAuthTag(Buffer.from(v.tag,'hex'));return JSON.parse(Buffer.concat([d.update(Buffer.from(v.ciphertext,'hex')),d.final()]).toString());}finally{k.fill(0);}
}
export async function saveRecord(path:string,identity:LocalIdentity,context:string,value:unknown){await privateSave(path,sealRecord(identity,context,value));}
export async function readRecord<T>(path:string,identity:LocalIdentity,context:string):Promise<T>{return openRecord(identity,context,await privateRead(path,32_000_000)) as T;}
