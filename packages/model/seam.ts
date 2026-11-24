/** Seam's Zcash header relay on Base Sepolia. It stores a Zcash testnet header only after checking its
 * Equihash solution, difficulty and chain work, so anyone may feed it and a feeder can delay it but not fool it. */
import {parseAbi} from 'viem';

export const seamRelayAddress='0x77ceDADCFf8bE399C67AB579Ad739820FaC5cE0c';
export const zcashTestnetNetworkId='0x9319c941cc6f14fa909d37052da40b85687db2512b320009fcf27cb3815e1e39';
export const seamRelayAbi=parseAbi([
 'function networkId() view returns (bytes32)',
 'function bestChainTip() view returns (bytes32 blockHash,uint256 height,uint256 chainWork)',
 'function bestBlockHashAt(uint256 height) view returns (bytes32)',
 'function headerOf(bytes32 blockHash) view returns ((bool known,bytes32 prevHash,uint256 height,uint256 time,uint256 bits,uint256 chainWork,bytes32 merkleRoot,bytes32 blockCommitments))',
 'function isInBestChain(bytes32 blockHash) view returns (bool)',
 'function confirmations(bytes32 blockHash) view returns (uint256)',
]);
/** The relay keeps hashes in Zcash's internal byte order; explorers and RPCs show them reversed. */
export const swapByteOrder=(hex:string)=>(hex.replace(/^0x/,'').match(/../g)??[]).reverse().join('');
