/** Explicit use of original ordinary test-wallet change for a fresh test only. */
import {spawn} from 'node:child_process';
import {resolve} from 'node:path';
async function main(){
 const args=process.argv.slice(2),sending=args.includes('--send-isolated-test');
 const [action,source,session,...extra]=args.filter(a=>a!=='--trusted-test-source'&&a!=='--send-isolated-test');
 if(!args.includes('--trusted-test-source')||!['refill-prepare','refill-recycle-prepare','refill-broadcast'].includes(action)||![source,session].every(v=>/^[a-f0-9]{32}$/.test(v??''))||source===session||extra.length||sending!==(action==='refill-broadcast'))throw new Error('Use refill-prepare/broadcast SOURCE FRESH_SESSION --trusted-test-source and explicit send flag only for broadcast');
 const root=resolve(import.meta.dirname,'../../..');
 await new Promise<void>((accept,reject)=>{
  const child=spawn(resolve(root,'.local/native-target/release/sicara-native'),['--live-session','--trusted-test-source',...(sending?['--send-isolated-test']:[])],{cwd:root,env:{PATH:process.env.PATH,RAYON_NUM_THREADS:'2'},stdio:['pipe','pipe','pipe']});
  let output='',category='',failed=false;
  const stop=()=>{failed=true;child.kill('SIGTERM');};const timer=setTimeout(stop,130_000);
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  child.stderr.on('data',data=>{const match=String(data).match(/Native failure category: ([a-z-]{1,70})/);if(match)category=match[1];});
  child.stdout.on('data',data=>{output+=String(data);if(output.length>20_000)stop();});
  child.once('error',()=>{failed=true;});child.stdin.on('error',stop);
  child.once('close',code=>{
   clearTimeout(timer);process.removeListener('SIGINT',stop);process.removeListener('SIGTERM',stop);
   try{if(code!==0||failed)throw new Error(`Refill stopped${category?` (${category})`:''}; preserve original intent and exact packet.`);
    if(/fvk|spendingKey|keyPackage|rawTransaction/i.test(output))throw new Error('Unsafe refill output');
    const report=JSON.parse(output);if(report.broadcastEnabled!==sending||report.publicDepositsEnabled!==false||report.source!==source||report.session!==session)throw new Error('Invalid refill scope');
    console.log(JSON.stringify(report,null,2));accept();
   }catch(error){reject(error);}
  });child.stdin.end(JSON.stringify({action,source,session}));
 });
}
void main().catch(error=>{console.error(error instanceof Error?error.message:'Refill stopped; preserve state.');process.exitCode=1;});
