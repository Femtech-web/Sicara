/** Local-only role stack. No network transactions or old loan keys are accessed. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,writeFile} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {join,resolve} from 'node:path';
import {roleServer,clientServer} from '../../../packages/participant/role-server';import {listen,close} from '../../../packages/shared/http';
const root=resolve(import.meta.dirname,'../../..'),binary=join(root,'.local/native-target/release/sicara-native');
async function main(){
 const [action,name,origin='http://127.0.0.1:3000',...extra]=process.argv.slice(2);
 if(!['prepare','start'].includes(action)||!name||!/^[a-z0-9-]{1,48}$/.test(name)||extra.length)throw new Error('Use prepare/start NAME [LOCAL_APP_ORIGIN]');
 const home=join(root,'.local/private-services',name);
 if(action==='prepare'){
  await promisify(execFile)(binary,['--local-role-fixture',home],{env:{RAYON_NUM_THREADS:'2',NODE_ENV:'development'},timeout:120_000,maxBuffer:2000});
  const tokens={cosigner:randomBytes(32).toString('hex'),lender:randomBytes(32).toString('hex')};
  for(const role of ['cosigner','lender'] as const)await writeFile(join(home,role,'http-token'),tokens[role],{flag:'wx',mode:0o600});
  await writeFile(join(home,'client/peer-tokens.json'),JSON.stringify(tokens),{flag:'wx',mode:0o600});
  console.log(JSON.stringify({state:'fresh-offline-role-stack-prepared',home,publicDepositsEnabled:false}));return;
 }
 const manifest=JSON.parse(await readFile(join(home,'manifest.json'),'utf8'));
 if(manifest.mode!=='offline-fixture')throw new Error('CLI does not provision live signing authority');
 const peers=JSON.parse(await readFile(join(home,'client/peer-tokens.json'),'utf8'));
 const co=roleServer({home:join(home,'cosigner'),binary,mode:'offline-fixture',role:'cosigner',token:await readFile(join(home,'cosigner/http-token'),'utf8')});
 const lender=roleServer({home:join(home,'lender'),binary,mode:'offline-fixture',role:'lender',token:await readFile(join(home,'lender/http-token'),'utf8')});
 const servers=[co,lender];
 try{
  const coUrl=await listen(co,43121),lenderUrl=await listen(lender,43122);
  const client=clientServer({home:join(home,'client'),binary,mode:'offline-fixture',job:manifest.job,origin,cosigner:{url:coUrl,token:peers.cosigner},lender:{url:lenderUrl,token:peers.lender}});servers.push(client);
  const url=await listen(client,43120);
  console.log(JSON.stringify({state:'local-private-client-listening',url,origin,mode:'offline-fixture',liveDepositsEnabled:false}));
  await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});
 }finally{for(const server of servers.reverse())await close(server);}
}
void main().catch(()=>{console.error('Local private services stopped. Preserve the role directories; no funds were broadcast.');process.exitCode=1;});
