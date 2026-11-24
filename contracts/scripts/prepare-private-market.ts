/** Fresh isolated market only. Never overwrites the application's deployment. */
import {ethers,network,deployments} from 'hardhat';
import {mkdir,open,readFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
async function save(path:string,value:unknown){const f=await open(path,'wx',0o600);try{await f.writeFile(JSON.stringify(value,null,2));await f.sync();}finally{await f.close();}const d=await open(resolve(path,'..'),'r');try{await d.sync();}finally{await d.close();}}
let phase='identity';
async function main(){
 // 0.21 ZEC minimum gives a 10.5 cUSDC ceiling at the fixed demo price and 50% LTV.
 const minimum=Number(process.env.SICARA_ISOLATED_MINIMUM??100_000);if(![100_000,21_000_000].includes(minimum))throw new Error('Unsupported collateral minimum');
 const ceiling=BigInt(minimum)/2n;
 const session=process.env.SICARA_ISOLATED_SESSION,scenario=process.env.SICARA_ISOLATED_SCENARIO;
 if(network.name!=='sepolia'||(await ethers.provider.getNetwork()).chainId!==11155111n||!session||!/^[a-f0-9]{32}$/.test(session)||!['default','recovery'].includes(scenario??''))throw new Error('Isolated test identity required');
 const base=resolve('../.local/isolated-live',session),out=join(base,'public',`${scenario}-market.json`),packets=join(base,'client',`${scenario}-market-packets`);
 await mkdir(packets,{recursive:true,mode:0o700});
 const lock=await open(join(packets,'running.lock'),'wx',0o600);
 try{
 phase='signer';
 const key=process.env.SEPOLIA_PRIVATE_KEY;if(!key)throw new Error('Dedicated test signer required');
 const signer=new ethers.Wallet(key,ethers.provider),token=(await deployments.get('ConfidentialTestUSDC')).address;
 phase='deployment-packet';
 const factory=await ethers.getContractFactory('MatchedLendingPool',signer),packetPath=join(packets,'deploy.json');
 let packet;
 try{packet=JSON.parse(await readFile(packetPath,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;
  const now=(await ethers.provider.getBlock('latest'))!.timestamp;
  const short=process.env.SICARA_TEST_SHORT_SCHEDULE==='1';
  const args=[token,signer.address,minimum,now+(short?900:3600),now+(short?1020:4200),200] as const;
  const request=await factory.getDeployTransaction(...args);phase='gas-estimation';const estimate=await signer.estimateGas(request);console.log(JSON.stringify({deploymentGasEstimate:estimate.toString()}));
  if(estimate*12n/10n>35_000_000n)throw new Error('Deployment exceeds test gas bound');
  const raw=await signer.signTransaction(await signer.populateTransaction({...request,gasLimit:estimate*12n/10n}));
  packet={raw,hash:ethers.keccak256(raw),args};await save(packetPath,packet);
 }
 phase='packet-validation';
 const tx=ethers.Transaction.from(packet.raw);
 const expected=(await factory.getDeployTransaction(packet.args[0],packet.args[1],packet.args[2],packet.args[3],packet.args[4],packet.args[5])).data;
 if(tx.chainId!==11155111n||tx.from?.toLowerCase()!==signer.address.toLowerCase()||tx.to!==null||tx.value!==0n||tx.data!==expected||ethers.keccak256(packet.raw)!==packet.hash||packet.args[0].toLowerCase()!==token.toLowerCase()||packet.args[1].toLowerCase()!==signer.address.toLowerCase()||packet.args[2]!==minimum||packet.args[5]!==200)throw new Error('Deployment packet changed');
 phase='broadcast-and-confirm';
 let receipt=await ethers.provider.getTransactionReceipt(packet.hash);
 if(!receipt){
  const upfront=tx.gasLimit*(tx.maxFeePerGas??tx.gasPrice??0n)+tx.value;
  if(await ethers.provider.getBalance(signer.address)<upfront){const error=new Error('Top up the dedicated Sepolia test account; saved deployment is unchanged.');error.name='TestFundingRequired';throw error;}
  try{await ethers.provider.broadcastTransaction(packet.raw);}catch{/* Only reconcile this exact hash. */}
  for(let attempt=0;attempt<30&&!receipt;attempt++){await new Promise(done=>setTimeout(done,4000));receipt=await ethers.provider.getTransactionReceipt(packet.hash);}}
 if(!receipt||receipt.status!==1||!receipt.contractAddress||(await ethers.provider.getBlock(receipt.blockNumber))?.hash!==receipt.blockHash)throw new Error('Deployment not canonical');
 phase='contract-verification';
 const pool=await ethers.getContractAt('MatchedLendingPool',receipt.contractAddress);
 // A load-balanced RPC can serve a node that has not yet seen the new contract.
 let code='0x';for(let attempt=0;attempt<12&&code==='0x';attempt++){code=await ethers.provider.getCode(receipt.contractAddress);if(code==='0x')await new Promise(done=>setTimeout(done,5000));}
 if(code==='0x')throw new Error('Deployed code not visible yet');
 for(let attempt=0;;attempt++){try{
  if((await pool.token()).toLowerCase()!==token.toLowerCase()||(await pool.owner()).toLowerCase()!==signer.address.toLowerCase()||await pool.commonCeiling()!==ceiling||await pool.interestBps()!==200n||Number(await pool.repaymentCutoff())!==packet.args[3]||Number(await pool.settlementCutoff())!==packet.args[4])throw new Error('Deployed market differs');
  break;
 }catch(error){if(attempt>=11||(error as {code?:string}).code!=='BAD_DATA')throw error;await new Promise(done=>setTimeout(done,5000));}}
 const manifest={version:1,session,scenario,chainId:11155111,pool:receipt.contractAddress,token,attestor:signer.address,runtimeCodeHash:ethers.keccak256(code),repaymentCutoff:packet.args[3],settlementCutoff:packet.args[4],deploymentTx:packet.hash,deploymentBlockHash:receipt.blockHash,publicDepositsEnabled:false};
 try{await save(out,manifest);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST'||JSON.stringify(JSON.parse(await readFile(out,'utf8')))!==JSON.stringify(manifest))throw error;}
 console.log(JSON.stringify(manifest));
 }finally{await lock.close();const {unlink}=await import('node:fs/promises');await unlink(join(packets,'running.lock'));}
}
void main().catch((error:unknown)=>{console.error(`Isolated market preparation stopped at ${phase}; preserve and reconcile exact deployment packet.`);if(error instanceof Error){const e=error as Error&{code?:string;shortMessage?:string};console.error(JSON.stringify({name:e.name,code:e.code,reason:e.shortMessage?.replace(/https?:\/\/[^ ]+/g,'[endpoint]').slice(0,160)}));}process.exitCode=1;});
