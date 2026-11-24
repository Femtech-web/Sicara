/** Secret input requires a real local terminal; never argv, env, HTTP or logs. */
import {createInterface} from 'node:readline/promises';
export async function hiddenPassword(label:string){
 if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('Local terminal required');
 process.stdout.write(label);const input=process.stdin,wasRaw=!!input.isRaw;
 return new Promise<Buffer>((resolve,reject)=>{
  let value='';input.setRawMode(true);input.resume();input.setEncoding('utf8');
  const done=(error?:Error)=>{input.removeListener('data',read);input.setRawMode(wasRaw);input.pause();process.stdout.write('\n');if(error){value='';reject(error);}else{const b=Buffer.from(value);value='';resolve(b);}};
  const read=(chunk:string)=>{for(const ch of chunk){if(ch==='\u0003'||ch==='\u0004')return done(new Error('Cancelled'));if(ch==='\r'||ch==='\n')return done();if(ch==='\u007f'||ch==='\b')value=Array.from(value).slice(0,-1).join('');else if(ch>=' '&&ch!=='\u007f')value+=ch;if(Buffer.byteLength(value)>512)return done(new Error('Password too long'));}};
  input.on('data',read);
 });
}
export async function confirmLocal(question:string,expected:string){
 if(!process.stdin.isTTY||!process.stdout.isTTY)throw new Error('Local terminal required');const r=createInterface({input:process.stdin,output:process.stdout});try{if(await r.question(question)!==expected)throw new Error('Not approved');}finally{r.close();}
}
