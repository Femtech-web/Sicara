/** Existing isolated loan only: no new deposit, wallet funding or public API. */
import {resolve,join} from 'node:path';
import {mkdir,rmdir} from 'node:fs/promises';
import {recoveryRunner} from '../services/live-loan';
import {recoveryServer} from '../services/recovery-http';
import {listen,close} from '../../../packages/shared/http';
async function main(){
 const args=process.argv.slice(2),allow=args.includes('--allow-recovery-actions');
 const [session,scenario,origin='http://127.0.0.1:3000',...extra]=args.filter(a=>a!=='--allow-recovery-actions');
 if(extra.length||!/^[a-f0-9]{32}$/.test(session??'')||!['release','default','recovery'].includes(scenario??''))throw new Error('Use SESSION SCENARIO [LOCAL_ORIGIN] [--allow-recovery-actions]');
 const root=resolve(import.meta.dirname,'../../..'),lock=join(root,'.local/isolated-live',session,'browser-runner.lock');
 await mkdir(lock,{mode:0o700});
 try{
  const runner=await recoveryRunner(root,session,scenario,allow),server=recoveryServer(origin,runner);
  try{await listen(server,43120);console.log(JSON.stringify({state:'pinned-isolated-recovery-listening',session,scenario,actionsEnabled:allow,publicDepositsEnabled:false,independentOperators:false}));await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});}finally{await close(server);}
 }finally{await rmdir(lock);}
}
void main().catch(()=>{console.error('Pinned recovery service stopped. Preserve existing records; no automatic replacement.');process.exitCode=1;});
