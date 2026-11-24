/** One uninterrupted isolated admission run; never funds a wallet or enables intake. */
import {spawn} from 'node:child_process';
import {open,readFile,access,unlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
const root=resolve(import.meta.dirname,'../../..');
async function command(label:string,args:string[],cwd:string,session:string){
 console.log(JSON.stringify({stage:label,state:'started',publicDepositsEnabled:false}));
 return new Promise<string>((accept,reject)=>{
  const child=spawn('pnpm',args,{cwd,detached:true,env:{...process.env,SICARA_ISOLATED_SESSION:session,SICARA_ISOLATED_SCENARIO:'default',SICARA_ISOLATED_STEP:label},stdio:['ignore','pipe','pipe']});
  let output='',failed=false;
  const stop=()=>{failed=true;if(child.pid)try{process.kill(-child.pid,'SIGTERM');}catch{/* Already exited. */}};
  const timer=setTimeout(stop,240_000);process.once('SIGINT',stop);process.once('SIGTERM',stop);
  child.stderr.resume();child.once('error',()=>{failed=true;});
  child.stdout.on('data',bytes=>{output+=String(bytes);if(output.length>100_000)stop();});
  child.once('close',code=>{clearTimeout(timer);process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);
   if(failed||code!==0)return reject(new Error(`Isolated ${label} stopped; preserve exact packets`));
   console.log(JSON.stringify({stage:label,state:'finished',publicDepositsEnabled:false}));accept(output);
  });
 });
}
async function absent(path:string){try{await access(path);return false;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return true;throw e;}}
export async function runDefault(session:string,options:{base?:string;execute?:typeof command;now?:()=>number}={}){
 if(!/^[a-f0-9]{32}$/.test(session))throw new Error('Invalid isolated session');
 const base=options.base??join(root,'.local/isolated-live',session),execute=options.execute??command;
 const now=options.now??(()=>Math.floor(Date.now()/1000));
 const trust='--trusted-test-source',send='--send-isolated-test';
  // Display the actual chain-height policy before any live mutation. It is not
  // a wall-clock minute timer; confirmations and block production cannot be skipped.
  if(!options.execute)console.log(JSON.stringify({state:'isolated-test-schedule',session,defaultMaturityOffsetBlocks:80,directReturnOffsetBlocks:60,confirmationRequirement:10,clock:'Zcash block heights; not seconds',publicDepositsEnabled:false}));
 // Refuse spent/expired preparations BEFORE deploying or supplying liquidity.
 for(const name of ['client/default-decision.json','client/default-cancel-intent.json','public/default-market.json','client/default-market-packets/deploy.json'])if(!await absent(join(base,name)))throw new Error('Existing market/decision requires reconciliation; use a fresh confirmed session');
 const manifest=JSON.parse(await readFile(join(base,'client/funding-split.json'),'utf8'));
 if(manifest.session!==session||manifest.network!=='zcash-testnet'||manifest.fundingMode!=='single-default')throw new Error('Fresh isolated funding required');
 const lockPath=join(base,'client/default-coordinator.lock'),lock=await open(lockPath,'wx',0o600);
 try{
  const result=await execute('confirmed-collateral',['privacy:live','scan',session,'default',trust],root,session);
  const start=result.lastIndexOf('\n{');
  if(start<0&&!result.startsWith('{'))throw new Error('Missing collateral scan report');
  const scan=JSON.parse(result.slice(start<0?0:start+1));
  if(scan.state!=='confirmed-note-found'||scan.confirmedUnspentNotes!==1)throw new Error('Collateral not confirmed; no deployment permitted');
  const snapshot=JSON.parse(await readFile(join(base,'client/default-scan.json'),'utf8'));
  if(!Array.isArray(snapshot.notes)||snapshot.notes.filter((n:{txid:string;value:string;spent:boolean})=>n.txid===manifest.txid&&n.value==='200000'&&n.spent===false).length!==1)throw new Error('Exact designated funding note required before deployment');
  await execute('fresh-market',['exec','hardhat','run','scripts/prepare-private-market.ts','--network','sepolia'],join(root,'contracts'),session);
  const evm=(step:string)=>execute(step,['exec','hardhat','run','scripts/private-lock-loan.ts','--network','sepolia'],join(root,'contracts'),session);
  await evm('supply');
  const market=JSON.parse(await readFile(join(base,'public/default-market.json'),'utf8'));
  if(market.repaymentCutoff-now()<180)throw new Error('Insufficient EVM admission window; collateral remains unfrozen');
  // No build, prompt, migration or human pause between these live stages.
  await execute('freeze-and-early-rejection',['privacy:unpaid','unpaid-prime',session,'default',trust,send],root,session);
  await evm('register');await evm('borrow');
  return {state:'isolated-unpaid-loan-funded',session,next:'After cutoffs, resolve nonzero debt before recovery; never interpret a missing proof as default.',publicDepositsEnabled:false,independentOperators:false};
 }finally{await lock.close();await unlink(lockPath);}
}
async function main(){
 const [session,trust,send,...extra]=process.argv.slice(2);
 if(!session||trust!=='--trusted-test-source'||send!=='--send-isolated-test'||extra.length)throw new Error('Explicit isolated start arguments required');
 console.log(JSON.stringify(await runDefault(session)));
}
if(process.argv[1]===import.meta.filename)void main().catch(()=>{console.error('Default coordinator stopped. Preserve session and exact packets; no automatic new market, replacement or retry.');process.exitCode=1;});
