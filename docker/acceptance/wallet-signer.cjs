// Two real Sepolia test wallets for the browser, standing in for a person clicking "confirm".
// Keys stay in this process. The page only ever sees addresses, signatures and hashes.
const R=process.argv[2];
const {createServer}=require('node:http'),{readFileSync,writeFileSync}=require('node:fs');
const {privateKeyToAccount}=require(R+'/node_modules/viem/_cjs/accounts/index.js');
const {createWalletClient,http,hexToString}=require(R+'/node_modules/viem/_cjs/index.js');
const {sepolia}=require(R+'/node_modules/viem/_cjs/chains/index.js');
const keys=JSON.parse(readFileSync(process.argv[3],'utf8')),rpc=readFileSync(process.argv[4],'utf8').trim();
const accounts=keys.map(k=>privateKeyToAccount(k)),clients=accounts.map(account=>createWalletClient({account,chain:sepolia,transport:http(rpc,{timeout:60_000})}));
writeFileSync(process.argv[5],`(()=>{const accts=${JSON.stringify(accounts.map(a=>a.address))};let i=0;const ls={};const call=(method,params)=>fetch('http://127.0.0.1:47999/',{method:'POST',headers:{'Content-Type':'text/plain'},body:JSON.stringify({i,method,params})}).then(async r=>{const v=await r.json();if(v.error)throw new Error(v.error);return v.result;});
window.__switch=n=>{i=n;(ls.accountsChanged||[]).forEach(f=>f([accts[i]]));};window.__account=()=>accts[i];
window.ethereum={isMetaMask:true,on(e,f){(ls[e]=ls[e]||[]).push(f);},removeListener(e,f){ls[e]=(ls[e]||[]).filter(x=>x!==f);},request:async({method,params})=>{if(method==='eth_requestAccounts'||method==='eth_accounts')return [accts[i]];if(method==='eth_chainId')return '0xaa36a7';if(method==='wallet_switchEthereumChain')return null;if(method==='wallet_getPermissions'||method==='wallet_requestPermissions')return [{parentCapability:'eth_accounts'}];return call(method,params);}};})();`);
createServer(async(req,res)=>{
 res.setHeader('Access-Control-Allow-Origin','http://127.0.0.1:3000');res.setHeader('Access-Control-Allow-Headers','*');if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
 let b='';for await(const c of req)b+=c;const {i,method,params=[]}=JSON.parse(b),client=clients[i];
 try{
  let result;
  if(method==='personal_sign')result=await client.signMessage({message:hexToString(params[0])});
  else if(method==='eth_signTypedData_v4'){const t=typeof params[1]==='string'?JSON.parse(params[1]):params[1];const types={...t.types};delete types.EIP712Domain;
   // JSON makes the chain id a string, and viem drops a string chain id from the signed domain.
   result=await client.signTypedData({domain:{...t.domain,...(t.domain.chainId===undefined?{}:{chainId:BigInt(t.domain.chainId)})},types,primaryType:t.primaryType,message:t.message});}
  else if(method==='eth_sendTransaction'){const t=params[0];console.log(`send wallet=${i} to=${t.to} selector=${String(t.data).slice(0,10)}`);result=await client.sendTransaction({to:t.to,data:t.data,value:t.value?BigInt(t.value):undefined,gas:t.gas?BigInt(t.gas):undefined});}
  else result=await client.request({method,params});
  res.end(JSON.stringify({result}));
 }catch(e){console.log(`error ${method}: ${String(e.shortMessage||e.message).slice(0,200)}`);res.end(JSON.stringify({error:String(e.shortMessage||e.message).slice(0,200)}));}
}).listen(47999,'127.0.0.1',()=>console.log('wallet-signer-ready'));
