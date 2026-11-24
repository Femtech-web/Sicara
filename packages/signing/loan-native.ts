import {VerificationUnavailable} from '../verification/chain-verification';
import {appendFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
/** A session keeps the source policy it was created under; native rechecks this. */
function sourceFlag(root:string,session?:string){try{if(session&&/^[a-f0-9]{32}$/.test(session)&&JSON.parse(readFileSync(join(root,'.local/isolated-live',session,'session.json'),'utf8')).trust==='zec-rocks-with-second-operator-mined-anchor')return '--mined-anchor-route';}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}return '--trusted-test-source';}
/** Client-side native operations; no peer key-share file is used by these stages. */
export function loanNative(root:string,request:Record<string,string>,sending=false,signal?:AbortSignal):Promise<Record<string,unknown>>{
 return new Promise((resolve,reject)=>{
  const child=spawn(join(root,'.local/native-target/release/sicara-native'),['--live-session',sourceFlag(root,request.session),...(sending?['--send-isolated-test']:[])],{cwd:root,env:{PATH:process.env.PATH,RAYON_NUM_THREADS:'2',NODE_ENV:'development'},signal,timeout:180_000,stdio:['pipe','pipe','pipe']});
  let problem='';child.stderr.on('data',b=>{problem=(problem+String(b)).slice(-400);});
  let bytes='';child.stdout.on('data',b=>{bytes+=String(b);if(bytes.length>40_000)child.kill();});child.once('error',()=>reject(new Error('Native loan step unavailable')));child.stdin.on('error',()=>reject(new Error('Native loan input closed')));
  child.once('close',code=>{try{if(code!==0||/fvk|keyPackage|rawTransaction|spendingKey/i.test(bytes))throw new Error();const r=JSON.parse(bytes);if(r.broadcastEnabled!==sending)throw new Error();resolve(r);}catch{if(problem&&!/fvk|keyPackage|rawTransaction|spendingKey/i.test(problem))void appendFile(join(root,'.local/native-stops.log'),`${new Date().toISOString()} ${request.action}: ${problem.trim()}\n`,{mode:0o600}).catch(()=>{});reject(!sending&&/network-(transport|timeout)/.test(problem)?new VerificationUnavailable():new Error('Native loan step stopped. Preserve the exact session.'));}});child.stdin.end(JSON.stringify(request));
 });
}
