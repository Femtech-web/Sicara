/** Explicit isolated recovery commands. No implicit funding or broadcast. */
import {spawn} from 'node:child_process';
import {resolve,join} from 'node:path';
import {admitUnpaid,type UnpaidAction} from '../../../packages/signing/unpaid-admission';
import {CommonCeilingSettlementVerifier} from '../../../packages/verification/lock-settlement';
import {nativeLockEffects} from '../../../packages/verification/lock-effects';
const root=resolve(import.meta.dirname,'../../..');
const binary=join(root,'.local/native-target/release/sicara-native');
const actions=['unpaid-early-review','unpaid-prime','unpaid-early-diagnose','unpaid-status','unpaid-early-reconcile','unpaid-early','unpaid-audit','unpaid-transition','unpaid-prepare','unpaid-sign','unpaid-broadcast','unpaid-confirm'];
async function native(action:string,session:string,scenario:string,sending:boolean,admission?:string){
 return new Promise<Record<string,unknown>>((accept,reject)=>{
  const child=spawn(binary,['--live-session','--trusted-test-source',...(sending?['--send-isolated-test']:[])],{cwd:root,env:{PATH:process.env.PATH,RAYON_NUM_THREADS:'2'},stdio:['pipe','pipe','pipe']});
  let output='';let failed=false;
  const stop=()=>{failed=true;child.kill('SIGTERM');};
  const timer=setTimeout(stop,130_000);
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  let category='';
  child.stderr.on('data',chunk=>{const match=String(chunk).match(/Native failure category: ([a-z-]{1,70})/);if(match)category=match[1];});
  child.stdout.on('data',chunk=>{output+=chunk.toString();if(output.length>20_000)stop();});
  child.stdin.on('error',stop);child.once('error',()=>{failed=true;});
  child.once('close',code=>{
   clearTimeout(timer);process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);
   try{
    if(code!==0||failed){if(category)console.error(`Native failure category: ${category}`);throw new Error('Native unpaid stage rejected; preserve local records and reconcile before retrying.');}
    if(/fvk|spendingKey|keyPackage|rawTransaction|redactedPczt/i.test(output))throw new Error('Unsafe unpaid output');
    const result=JSON.parse(output);
    if(result.broadcastEnabled!==sending||result.publicDepositsEnabled!==false)throw new Error('Unexpected unpaid report scope');
    accept(result);
   }catch(error){reject(error);}
  });
  child.stdin.end(JSON.stringify({action,session,scenario,...(admission?{admission}:{})}));
 });
}
async function main(){
 const args=process.argv.slice(2);
 const trusted=args.includes('--trusted-test-source'),sending=args.includes('--send-isolated-test');
 const [action,session,scenario,...extra]=args.filter(a=>a!=='--trusted-test-source'&&a!=='--send-isolated-test');
 if(!trusted||!actions.includes(action)||!/^[a-f0-9]{32}$/.test(session??'')||!['release','default','recovery'].includes(scenario??'')||extra.length)throw new Error('Use unpaid-ACTION SESSION SCENARIO --trusted-test-source');
 if(sending!==(action==='unpaid-prime'||action==='unpaid-transition'||action==='unpaid-broadcast'||action==='unpaid-early'||action==='unpaid-early-reconcile'||action==='unpaid-early-diagnose'))throw new Error('Explicit send flag required only for isolated broadcasts');
 let admission:string|undefined;
 if((sending&&action!=='unpaid-prime'&&!action.startsWith('unpaid-early'))||action==='unpaid-sign'){
  const rpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL;
  if(!rpc)throw new Error('Sepolia RPC required for fresh canonical nonzero-debt verification');
  if(action==='unpaid-transition')await native('unpaid-audit',session,scenario,false);
  admission=await admitUnpaid(join(root,'.local/isolated-live',session),session,scenario,action as UnpaidAction,
   new CommonCeilingSettlementVerifier(rpc),nativeLockEffects(binary));
 }
 const report=await native(action,session,scenario,sending,admission);
 console.log(JSON.stringify(report,null,2));
}
void main().catch((error:unknown)=>{
 console.error('Unpaid recovery stopped. Preserve keys, nonces and exact packets; no automatic replacement.');
 if(error instanceof Error&&/^[A-Za-z]{1,60}$/.test(error.name))console.error(`Failure type: ${error.name}`);
 if(error instanceof Error&&/^(Native unpaid stage rejected; preserve local records and reconcile before retrying\.|Invalid backup proposal|Unexpected backup proposal fields|Frozen backup transition changed|Escrow refund proposal changed|Backup loan group changed|Backup escrow effects rejected|Backup settlement changed|Unexpected unpaid report scope|Unsafe unpaid output)$/.test(error.message))console.error(error.message);
 process.exitCode=1;
});
