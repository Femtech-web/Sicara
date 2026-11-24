/** One-command local testing, deliberately separate from public deposit intake. */
import {join,resolve} from 'node:path';
import {access} from 'node:fs/promises';
import {localTestOptions,assertLocalPortsFree,managedLocalProcess,waitLocalReady,type ManagedLocalProcess} from '../../../packages/loan/local-test-launcher';
import {readEnrolledSetup} from '../../../packages/loan/enrolled-test-setup';
import {confirmLocal} from '../../../packages/shared/local-prompt';
async function main(){
 const root=resolve(import.meta.dirname,'../../..'),o=localTestOptions(process.argv.slice(2)),children:ManagedLocalProcess[]=[],controller=new AbortController();
 const stop=()=>controller.abort();process.once('SIGINT',stop);process.once('SIGTERM',stop);
 const env:NodeJS.ProcessEnv={PATH:process.env.PATH,HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,NODE_ENV:'development'},enrolled=['--env-file-if-exists=.env','--env-file-if-exists=contracts/.env','--import','tsx',join(root,'legacy/prototypes/scripts/private-enrolled.ts')];
 try{
  await assertLocalPortsFree();await access(join(root,'.local/native-target/release/sicara-native'));
  if(o.actions){console.log(`Controlled localhost test only. Uses valueless testnet ZEC and demo cUSDC. Same-host signers and explicitly trusted single-source chain checks.${o.myWallet?(o.myLender?' Two browser wallets are the borrower and the lender, and both need Sepolia ETH; the configured test key stays the market operator and attestor only.':' Your browser wallet is the borrower and needs Sepolia ETH; the configured test key stays the market operator, attestor and test lender funder.'):''} Public deposits stay disabled.`);await confirmLocal(o.fresh?'Create a fresh disposable enrolled test wallet? Type TESTNET: ':'Enable actions only for this existing saved test session? Type TESTNET: ','TESTNET');}
  if(controller.signal.aborted)return;
  if(o.fresh){try{await access(join(root,'.local/enrolled-journeys',o.name));throw new Error('This name already exists. Use --resume NAME; never replace an existing wallet.');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
   const prepared=managedLocalProcess(process.execPath,[...enrolled,'prepare',o.name,...(o.myWallet?['--my-wallet']:[])],{cwd:root,env});children.push(prepared);
   await Promise.race([prepared.closed,new Promise<void>(done=>controller.signal.addEventListener('abort',()=>done(),{once:true}))]);if(controller.signal.aborted)return;if(prepared.child.exitCode!==0)throw new Error('Fresh setup stopped. Preserve its files; do not create another wallet to bypass it.');children.pop();}
  const setup=await readEnrolledSetup(root,o.name);
  const services=managedLocalProcess(process.execPath,[...enrolled,'start',o.name,...(o.actions?['--allow-test-actions']:[]),...(o.myLender?['--my-wallets']:o.myWallet?['--my-wallet']:[])],{cwd:root,env});children.push(services);await waitLocalReady(43120,services);
  const app=managedLocalProcess(process.execPath,[join(root,'node_modules/next/dist/bin/next'),'dev','--hostname','127.0.0.1','--port','3000'],{cwd:root,env:{...env,SICARA_LOCAL_CLIENT_UI:'1'}});children.push(app);await waitLocalReady(3000,app);
  const status=await fetch('http://127.0.0.1:43120/status',{headers:{Origin:'http://127.0.0.1:3000'},signal:AbortSignal.timeout(5000)}).then(r=>{if(!r.ok)throw new Error('Local connection rejected');return r.json();});
  if(status.journey?.session!==setup.session||status.journey?.name!==o.name||status.liveDepositsEnabled!==false)throw new Error('Unexpected local journey');
  console.log(`\nSicara localhost is ready: http://127.0.0.1:3000/\nMode: ${o.actions?'controlled local test actions':'read-only verification of saved receipts'}\nOpen Private client → Connect private client.\n${o.actions?'Use the test stages in that dialog. For a transaction approval, run the command shown there in a second terminal; inspect it locally, then resume in the browser.':'Click Verify / refresh progress. This does not send a new deposit or borrow again.'}\nSession: ${o.name}\nGuide: private-notes/local-test-guide.md\nKeep this terminal open. Press Ctrl+C when idle to stop the app and its signing services. Do not close it during signing or an unconfirmed send.\n`);
  await Promise.race([new Promise<void>(done=>controller.signal.aborted?done():controller.signal.addEventListener('abort',()=>done(),{once:true})),...children.map(p=>p.closed)]);
 }finally{for(const p of children.reverse())await p.stop();process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);}
}
void main().catch(e=>{const m=e instanceof Error?e.message:'';console.error(m.startsWith('Port ')||m.startsWith('This name already exists')?m:'Local test stopped. Keep the saved session; no public intake was enabled. See private-notes/local-test-guide.md.');process.exitCode=1;});
