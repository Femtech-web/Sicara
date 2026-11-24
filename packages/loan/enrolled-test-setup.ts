/** Explicit same-host test orchestration, never a consumer root-management service. */
import {join} from 'node:path';
import {spawn,type ChildProcess} from 'node:child_process';
import {mkdir} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {privateRead,privateSave,privateDirectory,createVault,exportBackup} from '../custody/companion-vault';
import {roles,enrollmentContext,type Enrollment,type Role,type Participant,type Packet} from '../custody/enrollment';
export type EnrolledTestSetup={version:1;name:string;session:string;mode:'fresh-enrollment-same-host-test';enrollments:Record<'custody'|'escrow',Enrollment>;profiles:Record<Role,string>};
export async function actorAction(root:string,s:EnrolledTestSetup,role:Role,action:string,input:Record<string,unknown>){
 return new Promise<Record<string,unknown>>((ok,no)=>{const p=spawn(process.execPath,['--import','tsx',join(root,'cli/internal/enrolled-actor.ts'),s.profiles[role],role,'action'],{cwd:root,env:{PATH:process.env.PATH,NODE_ENV:'development'},stdio:['pipe','pipe','ignore'],timeout:180000});let bytes='';p.stdout.on('data',b=>{bytes+=b;if(bytes.length>300000)p.kill();});p.once('error',()=>no(new Error('Isolated actor unavailable')));p.stdin.on('error',()=>no(new Error('Isolated actor input closed')));p.once('close',code=>{try{if(code!==0)throw new Error();ok(JSON.parse(bytes));}catch{no(new Error('Isolated actor rejected '+action+' for '+role));}});p.stdin.end(JSON.stringify({action,input}));});
}
export async function startEnrolledActors(root:string,s:EnrolledTestSetup){
 const children:ChildProcess[]=[];
 const stop=async()=>{for(const p of children){if(p.exitCode===null&&p.signalCode===null)p.kill('SIGTERM');await new Promise<void>(done=>{if(p.exitCode!==null||p.signalCode!==null)done();else p.once('close',()=>done());});}};
 try{for(const role of roles){const p=spawn(process.execPath,['--import','tsx',join(root,'cli/internal/enrolled-actor.ts'),s.profiles[role],role,'serve'],{cwd:root,env:{PATH:process.env.PATH,NODE_ENV:'development',...(process.env.SICARA_TATUM_API_KEY?{SICARA_TATUM_API_KEY:process.env.SICARA_TATUM_API_KEY}:{}),...(process.env.SICARA_SEPOLIA_RPC_URL?{SICARA_SEPOLIA_RPC_URL:process.env.SICARA_SEPOLIA_RPC_URL}:process.env.SEPOLIA_RPC_URL?{SEPOLIA_RPC_URL:process.env.SEPOLIA_RPC_URL}:{})},stdio:['ignore','pipe','ignore']});children.push(p);await new Promise<void>((ok,no)=>{let bytes='';const timer=setTimeout(()=>{p.kill();no(new Error('Actor startup timeout'));},15000);p.stdout!.on('data',b=>{bytes+=b;if(bytes.length>1000){clearTimeout(timer);p.kill();no(new Error('Invalid actor output'));}try{const v=JSON.parse(bytes);if(v.ready===true&&v.role===role){clearTimeout(timer);ok();}}catch{/* Wait for one complete status line. */}});p.once('error',()=>{clearTimeout(timer);no(new Error('Actor startup failed'));});p.once('close',()=>{clearTimeout(timer);no(new Error('Actor exited before readiness'));});});}return stop;}catch(e){await stop();throw e;}
}
export async function readEnrolledSetup(root:string,name:string){if(!/^[a-z0-9-]{1,48}$/.test(name))throw new Error('Invalid isolated test name');const s=JSON.parse((await privateRead(join(root,'.local/enrolled-journeys',name,'setup.json'))).toString()) as EnrolledTestSetup;if(s.version!==1||s.name!==name||s.mode!=='fresh-enrollment-same-host-test'||s.session!==s.enrollments.custody.loan||s.session!==s.enrollments.escrow.loan)throw new Error('Isolated enrollment configuration changed');return s;}
export const standardMinimumZats=21_000_000;
export async function prepareEnrolledTest(root:string,name:string,minimumZats?:number){
 if(!/^[a-z0-9-]{1,48}$/.test(name))throw new Error('Invalid isolated test name');const dir=join(root,'.local/enrolled-journeys',name);await privateDirectory(join(root,'.local/enrolled-journeys'));await mkdir(dir,{mode:0o700});
 const session=randomBytes(16).toString('hex'),profiles={} as Record<Role,string>,participants:Participant[]=[];
 const setup:EnrolledTestSetup={version:1,name,session,mode:'fresh-enrollment-same-host-test',profiles,enrollments:{} as EnrolledTestSetup['enrollments']};
 for(const role of roles){const profile=join(dir,role);profiles[role]=profile;await privateDirectory(profile);const password=Buffer.from(randomBytes(32).toString('hex'));try{await createVault(profile,password);await exportBackup(profile,join(profile,'root-backup.vault'),password);await privateSave(join(profile,'isolated-test-password'),password);}finally{password.fill(0);}participants.push(await actorAction(root,setup,role,'identity',{enrollment:{loan:session,purpose:'custody'}}) as Participant);}
 for(const purpose of ['custody','escrow'] as const){const e:Enrollment={version:1,loan:session,network:'zcash-testnet',purpose,participants};setup.enrollments[purpose]=e;const one={} as Record<Role,Record<string,unknown>>,two={} as Record<Role,Record<string,unknown>>,three={} as Record<Role,Record<string,unknown>>;
  for(const role of roles)one[role]=await actorAction(root,setup,role,'start',{enrollment:e});
  for(const role of roles)two[role]=await actorAction(root,setup,role,'exchange',{enrollment:e,messages:roles.filter(r=>r!==role).flatMap(r=>one[r].messages as Packet[])});
  for(const role of roles)three[role]=await actorAction(root,setup,role,'finish',{enrollment:e,messages:roles.filter(r=>r!==role).flatMap(r=>(two[r].messages as Packet[]).filter(m=>JSON.parse(m.body).recipient===role))});
  const messages=roles.flatMap(r=>three[r].messages as Packet[]);for(const role of roles)await actorAction(root,setup,role,'confirm-enrollment',{enrollment:e,messages});
 }
 let port=43240;const witnesses:Record<Role,{enrollment:Enrollment;owner:Role;port:number}[]>={client:[],cosigner:[],lender:[]};
 for(const purpose of ['custody','escrow'] as const)for(const peer of roles)for(const owner of roles.filter(r=>r!==peer))witnesses[peer].push({enrollment:setup.enrollments[purpose],owner,port:port++});
 for(const [index,role]of roles.entries())await privateSave(join(profiles[role],'actor.json'),JSON.stringify({enrollment:setup.enrollments.custody,escrow:setup.enrollments.escrow,port:43221+index,escrowPort:43224+index,token:randomBytes(32).toString('hex'),witnesses:witnesses[role]}));
 await privateSave(join(dir,'setup.json'),JSON.stringify(setup));const stop=await startEnrolledActors(root,setup);
 try{
  for(const purpose of ['custody','escrow'] as const)for(const role of roles){const e=setup.enrollments[purpose],pins=roles.filter(r=>r!==role).map(peer=>({url:`http://127.0.0.1:${witnesses[peer].find(v=>v.owner===role&&v.enrollment.purpose===purpose)!.port}`,publicKey:participants.find(p=>p.role===peer)!.identity}));await actorAction(root,setup,role,'initialize-journal',{enrollment:e,witnesses:pins});}
  const lender=await actorAction(root,setup,'lender','lender-public',{enrollment:setup.enrollments.custody}),descriptor=JSON.parse(String(lender.body));
  for(const purpose of ['custody','escrow'] as const)for(const role of roles)await actorAction(root,setup,role,'configure-live',{enrollment:setup.enrollments[purpose],pin:{version:1,session,context:enrollmentContext(setup.enrollments[purpose]),lenderPublicKey:descriptor.publicKey,...(minimumZats!==undefined?{chainTrust:'mined-anchor-second-operator'}:{})}});
  await actorAction(root,setup,'client','initialize-live',{enrollment:setup.enrollments.custody,lender,...(minimumZats!==undefined?{minimumZats}:{})});
  const journey=join(root,'.local/loan-journeys',name);await privateDirectory(journey);await privateSave(join(journey,'config.json'),JSON.stringify({name,session,mode:'isolated-enrolled-client-test',publicDepositsEnabled:false,...(minimumZats!==undefined?{minimumZats}:{})}));
  const pub=JSON.parse((await privateRead(join(profiles.client,'loans',session,'custody/live/public/funding.json'))).toString());return {name,session,fundingAddress:pub.address,publicDepositsEnabled:false};
 }finally{await stop();}
}
