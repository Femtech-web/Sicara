/** One test recovery role per process; loopback only, read-only RPC environment. */
import {readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {roleServer} from '../../../packages/participant/role-server';import {listen,close} from '../../../packages/shared/http';
async function main(){
 const [name,role,...extra]=process.argv.slice(2);if(!/^[a-z0-9-]{1,48}$/.test(name??'')||!['client','cosigner','lender'].includes(role??'')||extra.length)throw new Error('Invalid pinned recovery role');
 const root=resolve(import.meta.dirname,'../../..'),home=join(root,'.local/private-loans',name,'escrow',role),token=JSON.parse(await readFile(join(home,'http-token'),'utf8'));
 if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))throw new Error('Invalid recovery token');
 const server=roleServer({home,binary:join(root,'.local/native-target/release/sicara-native'),mode:'testnet-loan',role:role as 'client'|'cosigner'|'lender',token,rpc:process.env.SICARA_SEPOLIA_RPC_URL});
 try{await listen(server,role==='client'?43123:role==='cosigner'?43124:43125);console.log(JSON.stringify({state:'recovery-role-listening',role,publicDepositsEnabled:false}));await new Promise<void>(done=>{process.once('SIGTERM',done);process.once('SIGINT',done);});}finally{await close(server);}
}
void main().catch(()=>{console.error('Recovery role stopped; preserve all journals.');process.exitCode=1;});
