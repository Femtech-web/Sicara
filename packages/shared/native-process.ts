import {spawn} from 'node:child_process';
/** Runs the native binary with a JSON request on stdin. Output that looks like key material is refused. */
export function nativeCall(binary:string,args:string[],request:unknown,signal?:AbortSignal):Promise<Record<string,unknown>>{
 return new Promise((accept,reject)=>{
  const child=spawn(binary,args,{env:{RAYON_NUM_THREADS:'2',NODE_ENV:'development'},stdio:['pipe','pipe','ignore'],signal,timeout:60_000});
  let output='';child.stdout.on('data',b=>{output+=String(b);if(output.length>200_000)child.kill();});
  child.once('error',()=>reject(new Error('Native signing unavailable')));child.stdin.on('error',()=>reject(new Error('Native input closed')));
  child.once('close',code=>{try{if(code!==0||/keyPackage|spendingKey|fvk|rawTransaction|pczt/i.test(output))throw new Error('Native signing rejected');const result:unknown=JSON.parse(output);if(!result||typeof result!=='object'||Array.isArray(result))throw new Error('Invalid native signing result');accept(result as Record<string,unknown>);}catch{reject(new Error('Native signing rejected'));}});
  child.stdin.end(JSON.stringify(request));
 });
}
