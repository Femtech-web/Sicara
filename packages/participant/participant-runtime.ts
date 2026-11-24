/** One participant's unlocked vault. No peer passwords, shares or auto-approval. */
import {join} from 'node:path';
import type {Server} from 'node:http';
import {privateRead,requireBackup,type LocalIdentity} from '../custody/companion-vault';
import {enrollmentContext,enrolledRole,checkEnrollmentAgreement,roles,type Enrollment,type Role} from '../custody/enrollment';
import {witnessServer} from '../custody/journal-witness';
import {enrolledRoleServer} from './enrolled-http';
import {listen,close} from '../shared/http';

type Witness={purpose:'custody'|'escrow';owner:Role;port:number};
type StrictTrust='cross-checked-trusted-rpc'|'mined-anchor-second-operator';
const strictTrust=(v:unknown):v is StrictTrust=>v==='cross-checked-trusted-rpc'||v==='mined-anchor-second-operator';
export type ParticipantConfig={version:1;loan:string;role:Role;chainTrust:StrictTrust;mode:'witness-only'|'signing';signingPort:number;escrowSigningPort?:number;witnesses:Witness[]};
export function participantConfig(value:unknown):ParticipantConfig{
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Participant configuration required');
 const c=value as ParticipantConfig;
 const port=(p:unknown)=>Number.isSafeInteger(p)&&Number(p)>=1024&&Number(p)<=65535;
 if(Object.keys(c).filter(k=>k!=='escrowSigningPort').sort().join(',')!=='chainTrust,loan,mode,role,signingPort,version,witnesses'||c.escrowSigningPort!==undefined&&(!port(c.escrowSigningPort)||c.escrowSigningPort===c.signingPort)||c.version!==1||typeof c.loan!=='string'||!/^[a-f0-9]{32}$/.test(c.loan)||!roles.includes(c.role)||!strictTrust(c.chainTrust)||!['witness-only','signing'].includes(c.mode)||!port(c.signingPort)||!Array.isArray(c.witnesses)||c.witnesses.length!==4)throw new Error('Invalid participant configuration');
 const ports=new Set([c.signingPort,...(c.escrowSigningPort?[c.escrowSigningPort]:[])]),slots=new Set<string>();
 for(const w of c.witnesses){
  if(!w||Object.keys(w).sort().join(',')!=='owner,port,purpose'||!['custody','escrow'].includes(w.purpose)||!roles.includes(w.owner)||w.owner===c.role||!port(w.port)||ports.has(w.port)||slots.has(`${w.purpose}:${w.owner}`))throw new Error('Invalid witness configuration');
  ports.add(w.port);slots.add(`${w.purpose}:${w.owner}`);
 }
 return structuredClone(c);
}
export async function assertParticipantTrust(home:string,expected?:StrictTrust){
 const pin=JSON.parse((await privateRead(join(home,'live-mode.json'))).toString());
 // Missing legacy policy is never interpreted as permission for this runtime.
 if(!strictTrust(pin.chainTrust)||expected!==undefined&&pin.chainTrust!==expected)throw new Error('Strict participant policy required');
}
export function participantRpc(value:string){
 const text=value.trim(),url=new URL(text);
 if(text.length>4096||url.username||url.password||url.hash||!(url.protocol==='https:'||url.protocol==='http:'&&url.hostname==='127.0.0.1'))throw new Error('Read-only HTTPS or loopback RPC required');
 return text;
}
export async function startParticipant(o:{vault:string;binary:string;identity:LocalIdentity;config:unknown;rpc?:string}){
 const c=participantConfig(o.config),servers:Server[]=[],enrollments={} as Record<'custody'|'escrow',Enrollment>;
 if(o.identity.mode!=='active')throw new Error('Recovered roots require journal-aware recovery before operation');
 await requireBackup(o.vault,o.identity);
 // Validate both local groups before opening any sockets. Read this vault only.
 for(const purpose of ['custody','escrow'] as const){
  const home=join(o.vault,'loans',c.loan,purpose),own=await enrolledRole(home,o.identity);
  if(own.role!==c.role||own.enrollment.purpose!==purpose||own.enrollment.loan!==c.loan)throw new Error('Participant identity differs from enrollment');
  await checkEnrollmentAgreement(home,o.identity);enrollments[purpose]=own.enrollment;
 }
 if(JSON.stringify(enrollments.custody.participants)!==JSON.stringify(enrollments.escrow.participants))throw new Error('Custody and escrow rosters differ');
 const home=join(o.vault,'loans',c.loan,'custody');
 if(c.mode==='signing'){await assertParticipantTrust(home,c.chainTrust);if(c.escrowSigningPort)await assertParticipantTrust(join(o.vault,'loans',c.loan,'escrow'),c.chainTrust);}
 let stopped=false;
 const stop=async()=>{if(stopped)return;stopped=true;for(const server of servers.reverse())await close(server);};
 try{
  for(const spec of c.witnesses){
   const e=enrollments[spec.purpose],context=enrollmentContext(e),owner=e.participants.find(p=>p.role===spec.owner)!;
   const server=witnessServer(join(o.vault,'witnesses',context,spec.owner),context,owner.identity,o.identity);
   servers.push(server);await listen(server,spec.port);
  }
  if(c.mode==='signing'){
   const token=(await privateRead(join(o.vault,'participant-service.token'))).toString().trim();
   const server=await enrolledRoleServer({home,binary:o.binary,identity:o.identity,token,rpc:o.rpc,requiredChainTrust:c.chainTrust});
   servers.push(server);await listen(server,c.signingPort);
   if(c.escrowSigningPort){const escrow=await enrolledRoleServer({home:join(o.vault,'loans',c.loan,'escrow'),binary:o.binary,identity:o.identity,token,rpc:o.rpc,requiredChainTrust:c.chainTrust});servers.push(escrow);await listen(escrow,c.escrowSigningPort);}
  }
  return {stop,status:{role:c.role,mode:c.mode,chainTrust:c.chainTrust,publicDepositsEnabled:false,independentOperatorsVerified:false}};
 }catch(e){await stop();throw e;}
}
