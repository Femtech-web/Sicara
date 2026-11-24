/** Test-only process adapter. Each process unlocks only its own profile. No env files. */
import {resolve} from 'node:path';
import {openVault} from '../../../packages/custody/companion-vault';
import {enrollmentAction,type EnrollmentAction} from '../../../packages/participant/enrollment-actions';
import {roles,type Role} from '../../../packages/custody/enrollment';
async function main(){
 if(process.env.NODE_ENV!=='test')throw new Error('Disposable-test adapter only');const [home,vault,role,binary,...extra]=process.argv.slice(2);if(extra.length||!home||!vault||!roles.includes(role as Role)||!binary)throw new Error('Pinned test role required');
 const chunks:Buffer[]=[];let total=0;for await(const b of process.stdin){total+=b.length;if(total>2_000_000)throw new Error('Oversized local action');chunks.push(Buffer.from(b));}const bytes=Buffer.concat(chunks);if(bytes.length>2_000_000)throw new Error('Oversized local action');const r=JSON.parse(bytes.toString()),password=Buffer.from(r.password);bytes.fill(0);
 const identity=await openVault(resolve(vault),password);password.fill(0);try{const result=await enrollmentAction(resolve(home),resolve(vault),resolve(binary),role as Role,identity,r.action as EnrollmentAction,r.input??{});console.log(JSON.stringify(result));}finally{identity.destroy();}
}
void main().catch((error:unknown)=>{const message=error instanceof Error?error.message:'';const category=['Invalid participant roster','Wrong local identity','Exchange signature rejected','Exchange context mismatch','Local native operation rejected','Incomplete DKG input','Invalid enrolled result','Invalid journal witness configuration','Stale or uncertain signing backup','Local signing state changed or rolled back','Witnesses disagree','Witness unavailable or checkpoint rejected','Companion binding changed','Companion identity mismatch'].includes(message.replace(/ \([a-z-]+\)$/,''))?message:'local-action-rejected';console.error(category);process.exitCode=1;});
