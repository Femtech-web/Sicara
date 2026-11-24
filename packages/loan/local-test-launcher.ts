/** Own-process lifecycle for the explicit loopback-only lending test. No keys or sends. */
import {spawn,type ChildProcess} from 'node:child_process';
import {createConnection} from 'node:net';
import {join} from 'node:path';
export const localTestPorts=[3000,43120,43221,43222,43223,43224,43225,43226,...Array.from({length:12},(_,i)=>43240+i)];
export function localTestOptions(args:string[]){
 const myLender=args.at(-1)==='--my-wallets',myWallet=myLender||args.at(-1)==='--my-wallet';if(myWallet)args=args.slice(0,-1);
 const fresh=args[0]==='--new',resume=args[0]==='--resume',name=fresh||resume?args[1]:args[0]??'enrolled-browser-20261103';
 if(myWallet&&!fresh&&!resume)throw new Error('--my-wallet and --my-wallets require --new or --resume');
 if(args.length>(fresh||resume?2:1)||!name||!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name)||name.startsWith('-'))throw new Error('Use local:test [NAME], --new NAME [--my-wallet|--my-wallets], or --resume NAME [--my-wallet|--my-wallets]');
 return {name,fresh,actions:fresh||resume,...(myWallet?{myWallet}:{}),...(myLender?{myLender}:{})};
}
export function portOpen(port:number){return new Promise<boolean>(done=>{const socket=createConnection({host:'127.0.0.1',port}),finish=(open:boolean)=>{socket.destroy();done(open);};socket.setTimeout(500);socket.once('connect',()=>finish(true));socket.once('error',()=>finish(false));socket.once('timeout',()=>finish(false));});}
export async function assertLocalPortsFree(ports=localTestPorts){for(const port of ports)if(await portOpen(port))throw new Error(`Port ${port} is already in use. Stop your existing test first; no process was stopped automatically.`);}
export type ManagedLocalProcess={child:ChildProcess;closed:Promise<void>;stop:()=>Promise<void>};
export function managedLocalProcess(command:string,args:string[],options:{cwd:string;env:NodeJS.ProcessEnv;stdio?:'inherit'|'ignore'}):ManagedLocalProcess{
 const io=options.stdio??'inherit';
 const child=spawn(process.execPath,[join(import.meta.dirname,'local-process-guard.mjs'),command,...args],{cwd:options.cwd,env:options.env,stdio:[io,io,io,'ipc'],detached:true});let stopped=false;
 const closed=new Promise<void>(done=>{child.once('close',()=>done());child.once('error',()=>done());});
 return {child,closed,async stop(){if(stopped)return closed;stopped=true;if(child.exitCode!==null||child.signalCode!==null)return closed;child.kill('SIGINT');
  const term=setTimeout(()=>{if(child.pid&&child.exitCode===null&&child.signalCode===null)try{process.kill(-child.pid,'SIGTERM');}catch{/* Already closed. */}},8000);
  const kill=setTimeout(()=>{if(child.pid&&child.exitCode===null&&child.signalCode===null)try{process.kill(-child.pid,'SIGKILL');}catch{/* Already closed. */}},13000);
  try{await closed;}finally{clearTimeout(term);clearTimeout(kill);}
 }};
}
export async function waitLocalReady(port:number,process:ManagedLocalProcess,timeout=45000){const until=Date.now()+timeout;while(Date.now()<until){if(process.child.exitCode!==null||process.child.signalCode!==null)throw new Error('Local test process exited; preserve the same session.');if(await portOpen(port))return;await new Promise(done=>setTimeout(done,200));}throw new Error('Local test startup timed out; preserve the same session.');}
