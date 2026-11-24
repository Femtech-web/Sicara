/** A signing process loads only its own role home and read-only RPC config. */
import {readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {roleServer} from '../../../packages/participant/role-server';import {listen,close} from '../../../packages/shared/http';
async function main(){
 const [name,role,port,...extra]=process.argv.slice(2);
 if(!/^[a-z0-9-]{1,48}$/.test(name??'')||!['cosigner','lender'].includes(role??'')||!['43121','43122'].includes(port??'')||extra.length)throw new Error('Pinned role arguments required');
 const root=resolve(import.meta.dirname,'../../..'),home=join(root,'.local/private-loans',name,role),token=JSON.parse(await readFile(join(home,'http-token'),'utf8'));
 if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))throw new Error('Invalid role token');
 const server=roleServer({home,binary:join(root,'.local/native-target/release/sicara-native'),mode:'testnet-loan',role:role as 'cosigner'|'lender',token,rpc:process.env.SICARA_SEPOLIA_RPC_URL});
 try{await listen(server,Number(port));console.log(JSON.stringify({state:'role-listening',role,independentOperators:false}));await new Promise<void>(done=>{process.once('SIGINT',done);process.once('SIGTERM',done);});}finally{await close(server);}
}
void main().catch(()=>{console.error('Private role stopped; preserve its journal.');process.exitCode=1;});
