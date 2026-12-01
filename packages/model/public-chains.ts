/** Reads public chains over JSON-RPC with no keys: Sepolia for the markets, Base Sepolia for Seam's Zcash relay.
 * Each read tries the next endpoint when one fails or doesn't know the answer, so one node can't decide a check. */
import {decodeFunctionResult,encodeFunctionData} from 'viem';
import {seamRelayAbi,seamRelayAddress,swapByteOrder} from './seam';
import {SourceUnavailable,type ChainReader,type Hash,type Receipt} from './public-evidence';

export const publicEndpoints={
 sepolia:['https://sepolia.gateway.tenderly.co','https://1rpc.io/sepolia','https://ethereum-sepolia-rpc.publicnode.com','https://sepolia.drpc.org'],
 baseSepolia:['https://sepolia.base.org','https://base-sepolia-rpc.publicnode.com'],
};

type Fetch=typeof fetch;
async function request(endpoints:string[],method:string,params:unknown[],fetcher:Fetch){
 let answered=false;
 // Free endpoints rate-limit bursts, so a read that nobody answered gets one slower second pass.
 for(let pass=0;pass<2;pass++){
  if(pass)await new Promise(r=>setTimeout(r,2_000));
  for(const url of endpoints){
   try{
    const r=await fetcher(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(15_000)});
    const v=await r.json() as {result?:unknown;error?:unknown};
    if(!r.ok||v.error||v.result===undefined)continue;
    if(v.result!==null)return v.result;
    answered=true;
   }catch{/* The next endpoint may answer. */}
  }
  if(answered)return null;
 }
 throw new SourceUnavailable();
}

export function publicChains(fetcher:Fetch=(...a)=>fetch(...a)):ChainReader{
 const sepolia=(method:string,params:unknown[])=>request(publicEndpoints.sepolia,method,params,fetcher);
 const relay=async<F extends 'networkId'|'bestChainTip'|'headerOf'|'isInBestChain'|'confirmations'>(functionName:F,args:readonly unknown[]=[])=>{
  const data=await request(publicEndpoints.baseSepolia,'eth_call',[{to:seamRelayAddress,data:encodeFunctionData({abi:seamRelayAbi,functionName,args} as never)},'latest'],fetcher);
  if(typeof data!=='string')throw new SourceUnavailable();
  return decodeFunctionResult({abi:seamRelayAbi,functionName,data:data as Hash} as never) as unknown;
 };
 return {
  receipt:async hash=>{
   const r=await sepolia('eth_getTransactionReceipt',[hash]) as {status:string;contractAddress:Hash|null;blockNumber:string;logs:{address:Hash;topics:Hash[];data:Hash}[]}|null;
   return r&&{status:r.status==='0x1'?'success':'reverted',contractAddress:r.contractAddress,blockNumber:Number(r.blockNumber),logs:r.logs} satisfies Receipt;
  },
  code:async address=>String(await sepolia('eth_getCode',[address,'latest'])) as Hash,
  call:async (to,data)=>String(await sepolia('eth_call',[{to,data},'latest'])) as Hash,
  relayNetwork:async()=>await relay('networkId') as Hash,
  relayTip:async()=>{const [block,height]=await relay('bestChainTip') as [Hash,bigint];return {height:Number(height),block:swapByteOrder(block)};},
  relayHeader:async block=>{
   const hash=`0x${swapByteOrder(block)}`;
   const [h,best,depth]=await Promise.all([relay('headerOf',[hash]),relay('isInBestChain',[hash]),relay('confirmations',[hash])]) as [{known:boolean;height:bigint;time:bigint;merkleRoot:Hash},boolean,bigint];
   return {known:h.known,height:Number(h.height),time:Number(h.time),merkleRoot:swapByteOrder(h.merkleRoot),inBestChain:best,confirmations:Number(depth)};
  },
 };
}
