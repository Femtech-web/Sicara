/** Each operator signs who runs their signer, and the borrower gathers the three statements for
 * the readiness check. A statement records a claim: it cannot prove who really holds a key. */
import {mkdir,readdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {openVault,privateRead} from '../packages/custody/companion-vault';
import {enrolledRole} from '../packages/custody/enrollment';
import {hiddenPassword} from '../packages/shared/local-prompt';
import {attestationMessage,checkStatements,type Attestation,type Manifest} from '../packages/loan/readiness';
const root=resolve(import.meta.dirname,'..');
async function main(){
 const [action,profile,...rest]=process.argv.slice(2);
 if(!/^[a-z0-9-]{1,48}$/.test(profile??'')||!(action==='sign'&&rest.length===2&&rest.every(v=>v.trim())||action==='collect'&&rest.length===3))throw new Error('Use private:attest sign PROFILE "YOUR NAME" "YOUR HOST" | collect PROFILE FILE FILE FILE');
 const vault=join(root,'.local/companion',profile),loans=await readdir(join(vault,'loans'));if(loans.length!==1)throw new Error('Exactly one joined loan is required');
 const loan=loans[0],custody=join(vault,'loans',loan,'custody');
 if(action==='sign'){
  const password=await hiddenPassword('Unlock your vault locally: ');let identity:Awaited<ReturnType<typeof openVault>>;try{identity=await openVault(vault,password);}finally{password.fill(0);}
  try{
   const own=await enrolledRole(custody,identity),statement={role:own.role,administrator:rest[0].trim(),host:rest[1].trim()};
   console.log(JSON.stringify({...statement,signature:identity.sign(Buffer.from(attestationMessage(loan,statement)))}));
  }finally{identity.destroy();}
  return;
 }
 const attestations=await Promise.all(rest.map(async f=>JSON.parse(await readFile(f,'utf8')) as Attestation));
 const roster={loan,enrollment:JSON.parse((await privateRead(join(custody,'enrollment.json'))).toString()),attestations};
 const problem=checkStatements(roster);if(problem)throw new Error(problem);
 const path=join(root,'.local/readiness/manifest.json');let saved:Partial<Manifest>={};
 try{saved=JSON.parse(await readFile(path,'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 await mkdir(join(root,'.local/readiness'),{recursive:true,mode:0o700});
 await writeFile(path,JSON.stringify({...saved,version:1,normal:profile,roster},null,1),{mode:0o600});
 console.log(`Recorded three operator statements for loan ${loan}. Run pnpm private:readiness to check them.`);
}
void main().catch(e=>{console.error(e instanceof Error&&e.message.length<200?e.message:'Statement stopped.');process.exitCode=1;});
