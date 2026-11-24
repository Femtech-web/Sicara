/** Human-unlocked participant service; never loads an env file or test password. */
import {join,resolve,isAbsolute} from 'node:path';
import {readFile,readdir} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {openVault,privateRead,privateSave,type LocalIdentity} from '../packages/custody/companion-vault';
import {hiddenPassword} from '../packages/shared/local-prompt';
import {reconcileInterrupted} from '../packages/custody/loan-journal';
import {participantConfig,participantRpc,startParticipant} from '../packages/participant/participant-runtime';
const root=resolve(import.meta.dirname,'..');
async function main(){
 const [profile,file,flag,rpcFile,...extra]=process.argv.slice(2);
 if(extra.length||!/^[a-z0-9-]{1,48}$/.test(profile??'')||!file||!isAbsolute(file)||flag!==undefined&&(flag!=='--rpc-file'||!rpcFile||!isAbsolute(rpcFile)))throw new Error('Use PROFILE ABSOLUTE_PUBLIC_CONFIG_JSON [--rpc-file ABSOLUTE_PRIVATE_RPC_FILE]');
 const bytes=await readFile(file);if(bytes.length>32768)throw new Error('Configuration too large');
 const config=participantConfig(JSON.parse(bytes.toString())),vault=join(root,'.local/companion',profile);
 const rpc=rpcFile?participantRpc((await privateRead(rpcFile,4096)).toString()):undefined;
 const password=await hiddenPassword(`Unlock your ${config.role} vault locally: `);let identity:LocalIdentity;
 try{identity=await openVault(vault,password);}finally{password.fill(0);}
 let stopped=false;const signal=()=>{stopped=true;done();};let done=()=>{};
 const shutdown=new Promise<void>(resolve=>{done=resolve;});
 process.once('SIGINT',signal);process.once('SIGTERM',signal);
 try{
  if(config.mode==='signing'){
   try{await privateSave(join(vault,'participant-service.token'),randomBytes(32).toString('hex'));}
   catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}
  }
  const runtime=await startParticipant({vault,binary:join(root,'.local/native-target/release/sicara-native'),identity,config,rpc});
  // Witnesses are the other participants, so this waits for them to come up too.
  void (async()=>{for(const loan of await readdir(join(vault,'loans')).catch(()=>[]))for(const part of ['custody','escrow'])for(let attempt=0;;attempt++){try{await reconcileInterrupted(join(vault,'loans',loan,part),identity);break;}catch(e){if(stopped||attempt>=24){console.error(`A saved signing step could not be completed automatically (${(e as Error).message}). Signing stays blocked for that loan.`);break;}await new Promise(r=>setTimeout(r,5000));}}})();
  try{
   console.log(`Your ${config.role} participant is unlocked (${config.mode}).\nStrict Zcash verification is required; no single-source fallback.\nListeners are loopback-only. Use authenticated SSH tunnels between separately controlled machines.\nPublic deposits remain disabled. This command does not verify operator independence.\nPasswords are not saved. Client transaction approval remains local. Press Ctrl+C to lock and stop.`);
   if(!stopped)await shutdown;
  }finally{await runtime.stop();}
 }finally{process.removeListener('SIGINT',signal);process.removeListener('SIGTERM',signal);identity.destroy();}
}
// The key is wiped by now, so a request still running must not carry on without it.
void main().then(()=>process.exit(0),()=>{console.error('Participant stopped. Check your backup, roster, strict policy and ports locally. Preserve all signing and witness journals.');process.exit(1);});
