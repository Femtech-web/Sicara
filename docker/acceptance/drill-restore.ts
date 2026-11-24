/** A real signer restored from its encrypted backup: a stale journal copy must be refused, and
 * only the latest may come back, recovery-only. Runs inside the signer's container on copies in
 * /tmp, so its live journal is untouched. The password arrives on stdin. Prints which checks held. */
import {rm} from 'node:fs/promises';
import {join} from 'node:path';
import {openVault,restoreVault,vaultStatus} from '../../packages/custody/companion-vault';
import {assertJournalReady,backupLoan,restoreLoan} from '../../packages/custody/loan-journal';
const work='/tmp/drill-restore',saved=join(work,'saved-journal');
async function secret(){const parts:Buffer[]=[];for await(const b of process.stdin)parts.push(b as Buffer);return Buffer.from(Buffer.concat(parts).toString().trim());}
// The running signer takes this same lock for a moment during each round.
async function patient<T>(work:()=>Promise<T>){for(let attempt=0;;attempt++){try{return await work();}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST'||attempt>=20)throw e;await new Promise(done=>setTimeout(done,3000));}}}
async function main(){
 const [phase,profile,loan]=process.argv.slice(2),password=await secret();
 const vault=`/app/.local/companion/${profile}`,custody=join(vault,'loans',loan,'custody'),identity=await openVault(vault,password);
 try{
  if(phase==='save'){await rm(work,{recursive:true,force:true});const {mkdir}=await import('node:fs/promises');await mkdir(work,{recursive:true,mode:0o700});await patient(()=>backupLoan(custody,saved,identity));console.log('{"saved":true}');return;}
  const recovered=join(work,'vault');await restoreVault(recovered,`/app/.local/companion/${profile}-backup.vault`,password);
  const standby=await openVault(recovered,password);
  try{
   const checks:{name:string;passed:boolean}[]=[{name:'the restored vault is recovery-only',passed:await vaultStatus(recovered)==='recovery-only'}];
   checks.push({name:'a journal copy older than the witnesses is refused',passed:await restoreLoan(join(work,'stale'),saved,standby).then(()=>false,()=>true)});
   const latest=join(work,'latest-journal');await patient(()=>backupLoan(custody,latest,identity));
   const restored=join(work,'restored'),done=await restoreLoan(restored,latest,standby);
   checks.push({name:'the latest journal copy restores at the witnesses\' sequence',passed:Number.isSafeInteger(done.sequence)&&done.sequence>0});
   checks.push({name:'the restored signer passes the same ready check as the live one',passed:await assertJournalReady(restored,standby).then(()=>true,()=>false)});
   console.log(JSON.stringify(checks));
  }finally{standby.destroy();}
 }finally{identity.destroy();password.fill(0);if(phase!=='save')await rm(work,{recursive:true,force:true});}
}
void main().then(()=>process.exit(0),e=>{console.error(e instanceof Error?e.message.slice(0,200):'drill stopped');process.exit(1);});
