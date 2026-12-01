/** One command per participant: runs the existing key setup between separate machines without
 * any machine seeing another's shares. Peer ports are reached through authenticated tunnels. */
import {readdir,stat} from 'node:fs/promises';
import {join} from 'node:path';
import type {Server} from 'node:http';
import {randomBytes} from 'node:crypto';
import {privateDirectory,privateRead,privateSave,sha256,type LocalIdentity} from '../custody/companion-vault';
import {participant,enrollmentContext,openFromPeer,sealForPeer,roles,type Enrollment,type Packet,type Participant,type Role} from '../custody/enrollment';
import {enrollmentAction} from './enrollment-actions';
import {witnessServer} from '../custody/journal-witness';
import {listen,close} from '../shared/http';
import type {Relay} from '../custody/enrollment-relay';
import type {ParticipantConfig} from './participant-runtime';
const purposes=['custody','escrow'] as const;
export type PortPlan={signing:number;escrow:number;witness:number};
export const defaultPorts:PortPlan={signing:43221,escrow:43224,witness:43240};
type WitnessSlot={host:Role;owner:Role;purpose:typeof purposes[number];port:number};
export function witnessPlan(base=defaultPorts.witness){
 const slots:WitnessSlot[]=[];let port=base;
 for(const purpose of purposes)for(const host of roles)for(const owner of roles.filter(r=>r!==host))slots.push({host,owner,purpose,port:port++});
 return slots;
}
export function participantPlan(role:Role,loan:string,ports:PortPlan=defaultPorts):ParticipantConfig{
 const index=roles.indexOf(role);
 return {version:1,loan,role,chainTrust:'mined-anchor-second-operator',mode:'signing',signingPort:ports.signing+index,escrowSigningPort:ports.escrow+index,witnesses:witnessPlan(ports.witness).filter(w=>w.host===role).map(({owner,purpose,port})=>({owner,purpose,port}))};
}
/** The peer ports this machine must forward; everything else stays private to its host. */
export function tunnelPlan(role:Role,ports:PortPlan=defaultPorts){
 const needed=witnessPlan(ports.witness).filter(w=>w.owner===role).map(w=>({peer:w.host,port:w.port}));
 if(role==='client')for(const peer of ['cosigner','lender'] as const)needed.push({peer,port:ports.signing+roles.indexOf(peer)},{peer,port:ports.escrow+roles.indexOf(peer)});
 return needed.sort((a,b)=>a.port-b.port);
}
export const rosterCode=(e:Enrollment)=>sha256(JSON.stringify({loan:e.loan,participants:e.participants})).slice(0,16).replace(/(.{4})(?=.)/g,'$1-');
export type JoinOptions={vault:string;binary:string;identity:LocalIdentity;role:Role;loan:string;relay:Relay;minimumZats:number;confirmRoster:(code:string,roster:Participant[])=>Promise<void>;status?:(message:string)=>void;ports?:PortPlan;pollMs?:number;signal?:AbortSignal;initializeClient?:boolean};
export async function joinEnrollment(o:JoinOptions){
 const ports=o.ports??defaultPorts,say=o.status??(()=>{}),{vault,binary,identity,role,loan,relay}=o,peers=roles.filter(r=>r!==role);
 const pause=()=>new Promise<void>(done=>setTimeout(done,o.pollMs??1500));
 const wait=async<T>(key:string):Promise<T>=>{for(;;){if(o.signal?.aborted)throw new Error('Stopped');const v=await relay.get(key);if(v!==null)return v as T;await pause();}};
 const act=(purpose:string,action:Parameters<typeof enrollmentAction>[5],input:Record<string,unknown>)=>enrollmentAction(join(vault,'loans',loan,purpose),vault,binary,role,identity,action,input);
 say('Sharing your public identity.');await relay.put(`roster/${role}`,participant(identity,role));
 const participants=await Promise.all(roles.map(r=>wait<Participant>(`roster/${r}`)));
 const enrollments=Object.fromEntries(purposes.map(purpose=>[purpose,{version:1,loan,network:'zcash-testnet',purpose,participants} as Enrollment])) as Record<typeof purposes[number],Enrollment>;
 for(const purpose of purposes)enrollmentContext(enrollments[purpose]);
 await o.confirmRoster(rosterCode(enrollments.custody),participants);
 await privateDirectory(join(vault,'loans'));await privateDirectory(join(vault,'loans',loan));
 for(const purpose of purposes){
  const enrollment=enrollments[purpose];await privateDirectory(join(vault,'loans',loan,purpose));say(`Creating the ${purpose} keys.`);
  const exchange=async(stage:string,action:'start'|'exchange'|'finish',messages:Packet[])=>{
   const own=(await act(purpose,action,{enrollment,messages})) as {messages:Packet[]};await relay.put(`${purpose}/${stage}/${role}`,own.messages);
   return Promise.all(peers.map(r=>wait<Packet[]>(`${purpose}/${stage}/${r}`))).then(all=>({own:own.messages,all:all.flat()}));
  };
  const one=await exchange('one','start',[]);
  const two=await exchange('two','exchange',one.all);
  const mine=two.all.filter(m=>JSON.parse(m.body).recipient===role);
  const three=await exchange('three','finish',mine);
  await act(purpose,'confirm-enrollment',{enrollment,messages:[...three.own,...three.all]});
 }
 const servers:Server[]=[];
 try{
  const plan=witnessPlan(ports.witness);
  for(const w of plan.filter(p=>p.host===role)){const e=enrollments[w.purpose],context=enrollmentContext(e),owner=participants[roles.indexOf(w.owner)];const s=witnessServer(join(vault,'witnesses',context,w.owner),context,owner.identity,identity);servers.push(s);await listen(s,w.port);}
  say('Waiting for your peers through the tunnels.');
  await relay.put(`witnesses/${role}`,true);await Promise.all(peers.map(r=>wait(`witnesses/${r}`)));
  const reachable=async(url:string)=>{for(;;){if(o.signal?.aborted)throw new Error('Stopped');try{await fetch(url,{signal:AbortSignal.timeout(3000)});return;}catch{await pause();}}};
  for(const purpose of purposes){
   const pins=peers.map(peer=>({url:`http://127.0.0.1:${plan.find(w=>w.host===peer&&w.owner===role&&w.purpose===purpose)!.port}`,publicKey:participants[roles.indexOf(peer)].identity}));
   // A journal is created once, so every witness must answer before the first attempt.
   for(const pin of pins)await reachable(pin.url);
   await act(purpose,'initialize-journal',{enrollment:enrollments[purpose],witnesses:pins});
  }
  await relay.put(`ready/${role}`,true);await Promise.all(peers.map(r=>wait(`ready/${r}`)));
  if(role==='lender')await relay.put('lender',await act('custody','lender-public',{enrollment:enrollments.custody}));
  const lender=await wait<{body:string}>('lender'),descriptor=JSON.parse(String(lender.body)) as {publicKey:string};
  for(const purpose of purposes)await act(purpose,'configure-live',{enrollment:enrollments[purpose],pin:{version:1,session:loan,context:enrollmentContext(enrollments[purpose]),lenderPublicKey:descriptor.publicKey,chainTrust:'mined-anchor-second-operator'}});
  // Service tokens only ever travel encrypted to the participant that calls that service.
  const tokenFile=join(vault,'participant-service.token');
  try{await privateSave(tokenFile,randomBytes(32).toString('hex'));}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
  const token=(await privateRead(tokenFile)).toString().trim(),custody=enrollments.custody;
  for(const to of peers)if(role!=='client'&&(to==='client'||role==='cosigner'))await relay.put(`token/${role}/${to}`,sealForPeer(identity,custody,role,to,token));
  const known:Partial<Record<Role,{token:string}>>={[role]:{token}};
  for(const from of peers)if(from!=='client'&&(role==='client'||from==='cosigner'))known[from]={token:openFromPeer(identity,custody,from,role,await wait<string>(`token/${from}/${role}`))};
  await privateSave(join(vault,'loans',loan,'peers.json'),JSON.stringify(known));
  if(role==='client'){
   if(o.initializeClient!==false){say('Creating your Zcash test wallet.');await act('custody','initialize-live',{enrollment:custody,lender,minimumZats:o.minimumZats});}
   await relay.put('client-initialized',true);
  }
  await wait('client-initialized');
 }finally{for(const s of servers.reverse())await close(s);}
 const config=participantPlan(role,loan,ports);await privateSave(join(vault,'loans',loan,'participant.json'),JSON.stringify(config));
 return {config,tunnels:tunnelPlan(role,ports),minimumZats:o.minimumZats,publicDepositsEnabled:false};
}

/** The one loan this vault finished joining. A join writes participant.json last, so an interrupted one is ignored. */
export async function joinedLoan(vault:string){
 const done:string[]=[];
 for(const loan of await readdir(join(vault,'loans')))if(/^[a-f0-9]{32}$/.test(loan)&&await stat(join(vault,'loans',loan,'participant.json')).then(()=>true,()=>false))done.push(loan);
 if(done.length!==1)throw new Error(done.length?'This profile joined more than one loan; use one profile per loan':'This profile hasn’t finished joining a loan');
 return done[0];
}
