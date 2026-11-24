/** Reads only the human-unlocked client profile selected in the local terminal. */
import {join} from 'node:path';
import {lstat} from 'node:fs/promises';
import {requireBackup,privateRead,type LocalIdentity} from './companion-vault';
import {enrolledRole,checkEnrollmentAgreement,enrollmentContext,type Enrollment} from './enrollment';
import {parseUserOnboarding,type UserOnboarding} from '../model/onboarding';
export async function userOnboarding(vault:string,identity:LocalIdentity,loan?:string):Promise<UserOnboarding>{
 if(identity.mode!=='active'||loan!==undefined&&!/^[a-f0-9]{32}$/.test(loan))throw new Error('Active user-owned client required');
 const status:UserOnboarding={version:1,mode:'user-owned',network:'zcash-testnet',keyOwnership:'locally-unlocked',backup:'required',loan:loan??null,enrollment:loan?'required':'not-selected',chainPolicy:'not-configured',chainVerified:false,independentOperatorsVerified:false,depositsEnabled:false,signingEnabled:false};
 try{await requireBackup(vault,identity);status.backup='verified';}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 if(!loan)return parseUserOnboarding(status);
 const base=join(vault,'loans',loan);
 try{const s=await lstat(base);if(!s.isDirectory()||s.isSymbolicLink()||s.mode&0o077)throw new Error('Unsafe enrollment directory');}
 catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return parseUserOnboarding(status);throw e;}
 // Partial, changed or foreign enrollment is not an invitation to replace keys.
 try{
  const groups:Enrollment[]=[];
  for(const purpose of ['custody','escrow'] as const){
   const home=join(base,purpose),own=await enrolledRole(home,identity);
   if(own.role!=='client'||own.enrollment.loan!==loan||own.enrollment.purpose!==purpose)throw new Error('Wrong enrolled client');
   await checkEnrollmentAgreement(home,identity);groups.push(own.enrollment);
  }
  if(JSON.stringify(groups[0].participants)!==JSON.stringify(groups[1].participants))throw new Error('Changed enrollment roster');
  status.enrollment='confirmed';
  try{
   const pin=JSON.parse((await privateRead(join(base,'custody','live-mode.json'))).toString());
   if(pin.session!==loan||pin.context!==enrollmentContext(groups[0]))throw new Error('Wrong loan policy');
   if(pin.chainTrust==='cross-checked-trusted-rpc')status.chainPolicy='strict';
   else if(pin.chainTrust===undefined||pin.chainTrust==='trusted-single-server-test-only')status.chainPolicy='test-only';
   else throw new Error('Unknown loan policy');
  }catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 }catch{status.enrollment='review-required';status.chainPolicy='not-configured';}
 return parseUserOnboarding(status);
}
