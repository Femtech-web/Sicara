/** LOCAL ONLY: private DKG/preparation output. Never log or return via HTTP. */
import {spawn} from 'node:child_process';
export async function sensitiveNative(binary:string,args:string[],request:unknown,timeoutMs=90_000){
 return new Promise<Record<string,unknown>>((resolve,reject)=>{
  const child=spawn(binary,args,{stdio:['pipe','pipe','pipe'],env:{RAYON_NUM_THREADS:'2',NODE_ENV:'development'},timeout:timeoutMs});let bytes='',errors='';
  // The binary writes only a fixed failure category to stderr; nothing else from it is kept.
  child.stderr.on('data',b=>{if(errors.length<4096)errors+=b;});
  child.stdout.on('data',b=>{bytes+=b;if(bytes.length>2_000_000)child.kill();});child.once('error',()=>reject(new Error('Local native operation unavailable')));child.stdin.on('error',()=>reject(new Error('Local input closed')));child.once('close',code=>{try{if(code!==0)throw new Error();const result=JSON.parse(bytes);bytes='';resolve(result);}catch{const category=/Native failure category: ([a-z-]{1,40})\n/.exec(errors)?.[1];errors='';reject(new Error(`Local native operation rejected${category?` (${category})`:''}`));}});child.stdin.end(JSON.stringify(request));
 });
}
