/** Local operator actions; HTTP exposes only checkpoint hashes, never these actions. */
import {join,resolve} from 'node:path';
import {participant,enrollmentStep,enrollmentContext,confirmEnrollment,checkEnrollmentAgreement,type Enrollment,type Role,type Packet} from '../custody/enrollment';
import {publishEnrolledRole,enrolledFixture,enrollJob,enrolledRound,configureEnrolledLive,importEnrolledLiveJob,type LiveEnrollment} from '../signing/enrolled-signing';
import {initializeJournal,backupLoan,restoreLoan,assertJournalReady,reconcileJournal} from '../custody/loan-journal';
import {bindCompanion,approveContext,reviewContext} from '../custody/local-consent';
import {privateRead,type LocalIdentity} from '../custody/companion-vault';
import type {RoundRequest} from '../signing/native-role';
import {enrolledLenderPublic,initializeEnrolledClient,type LenderPublic} from '../signing/enrolled-live-session';
import {prepareEnrolledLiveJob} from '../signing/enrolled-live-job';
import type {WitnessPin} from '../custody/journal-witness';
export type EnrollmentAction='identity'|'start'|'exchange'|'finish'|'initialize-journal'|'fixture'|'import-job'|'round'|'approve'|'backup-loan'|'restore-loan'|'check'|'reconcile'|'confirm-enrollment'|'lender-public'|'configure-live'|'initialize-live'|'prepare-live-job'|'import-live-job';
export async function enrollmentAction(home:string,vault:string,binary:string,role:Role,identity:LocalIdentity,action:EnrollmentAction,input:Record<string,unknown>){
 if(action==='identity')return participant(identity,role);
 if(['start','exchange','finish'].includes(action)){
  const e=input.enrollment as Enrollment;const result=await enrollmentStep(home,binary,e,role,identity,action as 'start'|'exchange'|'finish',input.messages as Packet[]??[]);
  if(action==='finish'){
   await publishEnrolledRole(home,identity);
   if(role==='client'){
    try{const pin=JSON.parse((await privateRead(join(home,'signing','companion-required.json'))).toString());if(pin.publicKey!==identity.publicKey)throw new Error('Wrong companion owner');}catch(err){if((err as NodeJS.ErrnoException).code!=='ENOENT')throw err;await bindCompanion(join(home,'signing'),vault,identity);}
   }
  }
  return result;
 }
 if(action==='confirm-enrollment')return confirmEnrollment(home,identity,input.messages as Packet[]);
 if(action==='initialize-journal'){await checkEnrollmentAgreement(home,identity);const e=JSON.parse((await privateRead(join(home,'enrollment.json'))).toString()) as Enrollment;await initializeJournal(home,identity,enrollmentContext(e),input.witnesses as [WitnessPin,WitnessPin]);return {state:'journal-anchored',publicDepositsEnabled:false};}
 const root=resolve(import.meta.dirname,'../..');
 if(action==='lender-public')return enrolledLenderPublic(home,binary,identity);
 if(action==='configure-live')return configureEnrolledLive(home,identity,input.pin as LiveEnrollment);
 if(action==='initialize-live')return initializeEnrolledClient(root,home,join(vault,'loans',String((input.enrollment as Enrollment).loan),'escrow'),binary,identity,input.lender as LenderPublic,input.minimumZats as number|undefined);
 if(action==='prepare-live-job'){
  if(input.purpose!=='default'&&input.purpose!=='return')throw new Error('Invalid live purpose');
  const bundle=await prepareEnrolledLiveJob(root,home,identity,input.purpose);await importEnrolledLiveJob(home,identity,bundle.client);return bundle.peer;
 }
 if(action==='import-live-job')return importEnrolledLiveJob(home,identity,input.bundle as Parameters<typeof importEnrolledLiveJob>[2]);
 if(action==='fixture')return enrolledFixture(home,binary,identity);
 if(action==='import-job')return enrollJob(home,identity,input.job as Record<string,unknown>);
 if(action==='round')return enrolledRound(home,binary,identity,input.request as RoundRequest,typeof input.rpc==='string'?input.rpc:undefined);
 if(action==='approve'){await assertJournalReady(home,identity);const job=String(input.job),roleHome=join(home,'signing'),c=await reviewContext(roleHome,job);await approveContext(roleHome,job,vault,identity,Buffer.from(JSON.stringify(input.reviewStatement??c.statement)));return {job,state:'locally-approved'};}
 if(action==='backup-loan')return backupLoan(home,String(input.destination),identity);
 if(action==='restore-loan')return restoreLoan(home,String(input.backup),identity);
 if(action==='reconcile')return reconcileJournal(home,identity);
 if(action==='check'){const {head}=await assertJournalReady(home,identity);return {sequence:head.sequence,state:'fresh-peer-checkpoints-agree',publicDepositsEnabled:false};}
 throw new Error('Unknown enrollment action');
}
