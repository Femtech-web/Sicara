/** Trusted local setup and separate role processes for an isolated fresh loan. */
import {spawn} from 'node:child_process';
import {mkdir,readFile,open,rmdir} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {join,resolve} from 'node:path';
import {loanNative} from '../../../packages/signing/loan-native';
import {freshJourney} from '../../../packages/loan/fresh-journey';
import {freshServer} from '../../../packages/loan/fresh-http';
import {listen,close} from '../../../packages/shared/http';
async function save(path:string,value:unknown){const f=await open(path,'wx',0o600);try{await f.writeFile(JSON.stringify(value));await f.sync();}finally{await f.close();}}
async function main(){
 const args=process.argv.slice(2),allow=args.includes('--allow-test-actions'),[action,name,origin='http://127.0.0.1:3000',...extra]=args.filter(a=>a!=='--allow-test-actions');
 if(!['prepare','start'].includes(action??'')||!/^[a-z0-9-]{1,48}$/.test(name??'')||extra.length)throw new Error('Use prepare/start NAME [LOCAL_ORIGIN] [--allow-test-actions]');
 const root=resolve(import.meta.dirname,'../../..'),dir=join(root,'.local/loan-journeys',name),home=join(root,'.local/private-loans',name);
 if(action==='prepare'){
  await mkdir(join(root,'.local/loan-journeys'),{recursive:true,mode:0o700});
  await mkdir(dir,{recursive:false,mode:0o700});
  const created=await loanNative(root,{action:'create'});if(typeof created.session!=='string'||!/^[a-f0-9]{32}$/.test(created.session))throw new Error('Invalid created session');
  for(const role of ['cosigner','lender']){await mkdir(join(home,role),{recursive:true,mode:0o700});await save(join(home,role,'http-token'),randomBytes(32).toString('hex'));}
  await save(join(dir,'config.json'),{name,session:created.session,mode:'isolated-client-test',trustedSetup:'same-host-only',publicDepositsEnabled:false});
  console.log(JSON.stringify({state:'fresh-private-test-created-not-funded',name,session:created.session,publicDepositsEnabled:false}));return;
 }
 const rpc=process.env.SICARA_SEPOLIA_RPC_URL??process.env.SEPOLIA_RPC_URL;if(!rpc)throw new Error('Read-only Sepolia RPC required');
 const lock=join(dir,'running.lock');await mkdir(lock,{mode:0o700});
 const children:ReturnType<typeof spawn>[]=[];
 try{
  for(const [role,port] of [['cosigner','43121'],['lender','43122']]){
   const child=spawn(process.execPath,['--import','tsx',join(root,'legacy/prototypes/scripts/private-role.ts'),name,role,port],{cwd:root,env:{PATH:process.env.PATH,NODE_ENV:'development',SICARA_SEPOLIA_RPC_URL:rpc},stdio:['ignore','ignore','ignore']});children.push(child);
   await new Promise<void>((done,reject)=>{child.once('error',reject);let attempts=0;const check=async()=>{if((child.exitCode!==null||child.signalCode!==null))return reject(new Error('Role process stopped'));try{const token=JSON.parse(await readFile(join(home,role,'http-token'),'utf8'));const r=await fetch(`http://127.0.0.1:${port}/health`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(1000)});const v=await r.json();if(v.role!==role||v.mode!=='testnet-loan')throw new Error();done();}catch{if(++attempts>=20)reject(new Error('Role unavailable'));else setTimeout(check,200);}};void check();});
  }
  const runner=await freshJourney(root,name,allow);
  const health=async()=>{const values=await Promise.all((['cosigner','lender'] as const).map(async role=>{try{const token=JSON.parse(await readFile(join(home,role,'http-token'),'utf8'));const r=await fetch(`http://127.0.0.1:${role==='cosigner'?43121:43122}/health`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(1000)});const v=await r.json();return v.role===role&&v.mode==='testnet-loan'?'online' as const:'offline' as const;}catch{return 'offline' as const;}}));return {cosigner:values[0],lender:values[1]};};
  const http=freshServer(origin,{...runner,health});
  try{await listen(http.server,43120);console.log(JSON.stringify({state:'fresh-private-journey-listening',name,session:runner.snapshot().session,actionsEnabled:allow,independentOperators:false,publicDepositsEnabled:false}));await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});}finally{await close(http.server);await http.drain();}
 }finally{
  for(const child of children){if((child.exitCode===null&&child.signalCode===null))child.kill('SIGTERM');await new Promise<void>(done=>{if((child.exitCode!==null||child.signalCode!==null))done();else child.once('close',()=>done());});}await rmdir(lock);
 }
}
void main().catch(()=>{console.error('Fresh private loan stopped. Preserve the session and all exact packets.');process.exitCode=1;});
