import test from 'node:test';
import assert from 'node:assert/strict';
import {custom,decodeFunctionData,encodeAbiParameters,parseAbiParameters,toHex,keccak256,zeroAddress,zeroHash,type Hex} from 'viem';
import {verifyUnusedMarket,cancellationAbi} from '../isolated/cancel-unused';
const a=(n:number)=>`0x${n.toString(16).padStart(40,'0')}` as Hex;
const h=(n:number)=>`0x${n.toString(16).padStart(64,'0')}` as Hex;
const key=h(1).slice(2),session='ab'.repeat(16);
const market={session,scenario:'default',pool:a(1),token:a(2),attestor:a(3),runtimeCodeHash:keccak256('0x6001'),chainId:11155111,publicDepositsEnabled:false,repaymentCutoff:1000,settlementCutoff:1200};
const run={...market,borrower:a(3),custodyKey:`0x${key}`,loanId:h(2),offerId:h(3)};
function source(mode:string){
 let blocks=0;
 return custom({request:async({method,params})=>{
  if(mode==='offline')throw new Error('unavailable');
  if(method==='eth_chainId')return toHex(mode==='wrong-chain'?1:11155111);
  if(method==='eth_blockNumber')return toHex(111);
  if(method==='eth_getCode')return mode==='wrong-code'?'0x6002':'0x6001';
  if(method==='eth_getBlockByNumber')return {number:toHex(100),hash:mode==='reorg'&&++blocks>1?h(99):h(10),timestamp:toHex(mode==='open'?999:1001),transactions:[]};
  if(method==='eth_call'){
   assert.equal((params as unknown[])[1],toHex(100));
   const {functionName}=decodeFunctionData({abi:cancellationAbi,data:(params as [{data:Hex}])[0].data});
   const encode=(types:string,values:unknown[])=>encodeAbiParameters(parseAbiParameters(types),values);
   switch(functionName){
    case 'owner':return encode('address',[mode==='wrong-owner'?a(9):market.attestor]);
    case 'token':return encode('address',[mode==='wrong-token'?a(9):market.token]);
    case 'repaymentCutoff':return encode('uint64',[mode==='wrong-cutoff'?999n:1000n]);
    case 'settlementCutoff':return encode('uint64',[1200n]);
    case 'consumedCustodyKey':return encode('bool',[mode==='used-key']);
    case 'loanState':return encode('address,bytes32,bytes32,bytes32,bytes32,bytes32,bool',[mode==='registered'?a(3):zeroAddress,zeroHash,zeroHash,zeroHash,zeroHash,zeroHash,false]);
    case 'offerForLoan':return encode('bytes32',[mode==='matched'?h(3):zeroHash]);
    case 'positionState':return encode('address,bytes32,bytes32,bytes32',[a(4),mode==='other-loan'?h(99):zeroHash,h(7),h(8)]);
   }
  }
  throw new Error(`Unexpected request ${method}`);
 }},{retryCount:0});
}
test('cancellation accepts only a confirmed closed market with the unused collateral key',async()=>{
 const result=await verifyUnusedMarket('unused',market,run,key,source('valid'));
 assert.deepEqual(result,{block:'100',blockHash:h(10)});
});
test('unavailable, open, changed, registered, matched or reorganized state cannot authorize cancellation',async()=>{
 for(const mode of ['offline','wrong-chain','wrong-code','wrong-owner','wrong-token','wrong-cutoff','open','used-key','registered','matched','other-loan','reorg']){
  await assert.rejects(verifyUnusedMarket('unused',market,run,key,source(mode)),mode);
 }
 for(const change of [{registered:true},{borrowVerified:true},{eligibility:{}},{custodyKey:h(99)}])await assert.rejects(verifyUnusedMarket('unused',market,{...run,...change},key,source('valid')),/identity mismatch/);
});
