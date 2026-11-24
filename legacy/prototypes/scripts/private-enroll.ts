/** Operator terminal only. Each participant uses its own vault and enrollment home. */
import {join,resolve,isAbsolute} from 'node:path';
import {readFile} from 'node:fs/promises';
import {openVault,privateRead,privateSave,sha256} from '../../../packages/custody/companion-vault';
import {roles,enrollmentContext,participant,type Enrollment,type Role} from '../../../packages/custody/enrollment';
import {enrollmentAction,type EnrollmentAction} from '../../../packages/participant/enrollment-actions';
import {hiddenPassword,confirmLocal} from '../../../packages/shared/local-prompt';
import {witnessServer} from '../../../packages/custody/journal-witness';
import {listen,close} from '../../../packages/shared/http';
import {reviewContext} from '../../../packages/custody/local-consent';
import {enrolledRoleServer} from '../../../packages/participant/enrolled-http';
import {nativeCall} from '../../../packages/shared/native-process';
import {enrolledRole} from '../../../packages/custody/enrollment';
const root=resolve(import.meta.dirname,'../../..'),binary=join(root,'.local/native-target/release/sicara-native');
async function main(){
 const [action,profile,role,inputFile,outputFile,...extra]=process.argv.slice(2);
 if(extra.length||!['identity','start','exchange','finish','initialize-journal','fixture','import-job','round','approve','backup-loan','restore-loan','check','reconcile','confirm-enrollment','witness','serve-role','lender-public','configure-live','initialize-live','prepare-live-job','import-live-job'].includes(action??'')||!/^[a-z0-9-]{1,48}$/.test(profile??'')||!roles.includes(role as Role)||!inputFile||!isAbsolute(inputFile))throw new Error('Use ACTION PROFILE ROLE ABSOLUTE_INPUT_JSON [ABSOLUTE_OUTPUT_JSON]');
 const inputBytes=await readFile(inputFile);if(inputBytes.length>1_000_000)throw new Error('Input too large');const input=JSON.parse(inputBytes.toString()),e=input.enrollment as Enrollment,context=action==='identity'?'':enrollmentContext(e);
 const vault=join(root,'.local/companion',profile),home=action==='identity'?vault:join(vault,'loans',e.loan,e.purpose);
 const password=await hiddenPassword('This participant’s local vault password: ');
 let identity:Awaited<ReturnType<typeof openVault>>;
 try{identity=await openVault(vault,password);}finally{password.fill(0);}
 try{
  if(action==='serve-role'){
   if(!Number.isSafeInteger(input.port)||input.port<1024||input.port>65535)throw new Error('Invalid local signing port');
   const token=await privateRead(String(input.tokenFile));if(!/^[a-f0-9]{64}$/.test(token.toString().trim()))throw new Error('Invalid private service token');
   const server=await enrolledRoleServer({home,binary,identity,token:token.toString().trim(),rpc:typeof input.rpc==='string'?input.rpc:undefined});
   try{await listen(server,input.port);console.log('Sealed signing service running on loopback. Client approvals remain local; no public deposits. Press Ctrl+C to stop.');await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});}finally{await close(server);}return;
  }
  if(action==='witness'){
   if(!roles.includes(input.owner)||input.owner===role||!Number.isSafeInteger(input.port)||input.port<1024||input.port>65535||JSON.stringify(e.participants.find(p=>p.role===role))!==JSON.stringify(participant(identity,role as Role)))throw new Error('Witness pins invalid');
   const owner=e.participants.find(p=>p.role===input.owner)!;
   const s=witnessServer(join(vault,'witnesses',context,input.owner),context,owner.identity,identity);try{await listen(s,input.port);console.log('Local checkpoint witness running. Press Ctrl+C to stop. Same-host administration is not independent custody.');await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});}finally{await close(s);}return;
  }
  if(['start','finish'].includes(action)){console.log(JSON.stringify(e.participants.map(p=>({role:p.role,identityFingerprint:sha256(Buffer.from(p.identity,'hex')),transportFingerprint:sha256(Buffer.from(p.transport,'hex'))})),null,2));}
  if(['start','finish'].includes(action))await confirmLocal(`Enroll ${role} for loan ${e.loan}, ${e.purpose}, testnet only. Verify all participant fingerprints and the roster before proceeding. Type ENROLL: `,'ENROLL');
  if(action==='reconcile')await confirmLocal('Complete only an already-recorded signing operation against both witnesses, without signing again. Type RECONCILE: ','RECONCILE');
  if(action==='restore-loan')await confirmLocal('Restore the complete loan journal into a fresh loan directory, only if both current witnesses agree. Type RESTORE: ','RESTORE');
  if(['configure-live','initialize-live','import-live-job'].includes(action))await confirmLocal('Pin this fresh enrollment for the isolated valueless test only. Public deposits remain disabled. Type TESTNET: ','TESTNET');
  if(action==='prepare-live-job'&&!outputFile)throw new Error('Public job exchange requires an explicit output file');
  if(action==='approve'){
   const own=await enrolledRole(home,identity);if(own.role!=='client'||typeof input.job!=='string'||!/^[a-f0-9]{32}$/.test(input.job))throw new Error('Client job required');
   const roleHome=join(home,'signing'),job=JSON.parse((await privateRead(join(roleHome,'jobs',input.job+'.json'),2_000_000)).toString());
   const reviewed=await reviewContext(roleHome,input.job),live=job.mode!=='offline-fixture';
   const receiver=live?JSON.parse((await privateRead(join(roleHome,'receiver.json'))).toString()).fvk:own.material.fvk;
   const output=await nativeCall(binary,['--review-client'],{fullPczt:job.pczt,receiverFvk:receiver});
   const effects=await nativeCall(binary,['--inspect-lock'],{custodyKey:job.custodyKey,nullifier:job.nullifier,pczt:job.pczt});
   if(output.digest!==job.digest||effects.digest!==job.digest||effects.plaintextPresent!==false||(job.mode==='testnet-default'?(effects.lockTime!==job.frozen?.maturity||effects.expiryHeight!==0):effects.privateReturnPolicyVerified!==true))throw new Error('Client review rejected');
   console.log(JSON.stringify({network:'zcash-testnet',scope:job.mode,job:job.id,digest:job.digest,recipient:output.recipient,receivedZatoshis:output.receivedZatoshis,expiry:effects.expiryHeight},null,2));
   await confirmLocal(`Type APPROVE ${job.digest.slice(0,12)} to approve this exact transaction for fifteen minutes: `,`APPROVE ${job.digest.slice(0,12)}`);if(JSON.stringify(JSON.parse((await privateRead(join(roleHome,'jobs',input.job+'.json'),2_000_000)).toString()))!==JSON.stringify(job))throw new Error('Review changed');input.reviewStatement=reviewed.statement;
  }
  const result=await enrollmentAction(home,vault,binary,role as Role,identity,action as EnrollmentAction,input);
  if(outputFile){if(!isAbsolute(outputFile))throw new Error('Absolute output path required');await privateSave(outputFile,JSON.stringify(result));console.log('Local operation complete. Exchange output saved; no transaction broadcast.');}
  else if(['identity','check','backup-loan','restore-loan'].includes(action))console.log(JSON.stringify(result));
  else console.log('Local operation complete. No transaction broadcast.');
 }finally{identity.destroy();}
}
void main().catch(()=>{console.error('Enrollment stopped. Retain the roster, encrypted shares and all signing/checkpoint journals; do not restart with replacement secrets.');process.exitCode=1;});
