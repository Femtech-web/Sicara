/** Isolated test actor. Reads only its own profile credential; never exports roots. */
import {join,resolve} from 'node:path';
import {privateRead,openVault} from '../../packages/custody/companion-vault';
import {enrollmentAction,type EnrollmentAction} from '../../packages/participant/enrollment-actions';
import {enrollmentContext,roles,type Enrollment,type Role} from '../../packages/custody/enrollment';
import {enrolledRoleServer} from '../../packages/participant/enrolled-http';
import {witnessServer} from '../../packages/custody/journal-witness';
import {listen,close} from '../../packages/shared/http';
async function main(){
 const [profile,role,mode]=process.argv.slice(2);if(!profile||!roles.includes(role as Role)||!['action','serve'].includes(mode))throw new Error('Isolated actor required');
 const vault=resolve(profile),password=await privateRead(join(vault,'isolated-test-password'));const id=await openVault(vault,password);password.fill(0);const binary=resolve('.local/native-target/release/sicara-native');
 try{
  if(mode==='action'){let bytes='';for await(const b of process.stdin){bytes+=b;if(bytes.length>1000000)throw new Error('Oversized actor request');}const r=JSON.parse(bytes),home=join(vault,'loans',r.input.enrollment.loan,r.input.enrollment.purpose);const result=await enrollmentAction(home,vault,binary,role as Role,id,r.action as EnrollmentAction,r.input);console.log(JSON.stringify(result));return;}
  const c=JSON.parse((await privateRead(join(vault,'actor.json'))).toString()),servers=[];
  try{
   for(const spec of c.witnesses){const e=spec.enrollment as Enrollment,owner=e.participants.find(p=>p.role===spec.owner)!;const s=witnessServer(join(vault,'witnesses',enrollmentContext(e),spec.owner),enrollmentContext(e),owner.identity,id);servers.push(s);await listen(s,spec.port);}
   const server=await enrolledRoleServer({home:join(vault,'loans',c.enrollment.loan,'custody'),binary,identity:id,token:c.token,rpc:process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL});servers.push(server);await listen(server,c.port);
   // Older test journeys have no escrow signing service.
   if(c.escrowPort){const escrow=await enrolledRoleServer({home:join(vault,'loans',c.enrollment.loan,'escrow'),binary,identity:id,token:c.token,rpc:process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL});servers.push(escrow);await listen(escrow,c.escrowPort);}
   console.log(JSON.stringify({ready:true,role}));await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});
  }finally{for(const s of servers.reverse())await close(s);}
 }finally{id.destroy();}
}
void main().catch(()=>{console.error('Isolated enrollment actor stopped. Preserve its private state.');process.exitCode=1;});
