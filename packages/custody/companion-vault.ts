/** Local encrypted root only. Loan FROST shares/nonces are NOT seed-derived or backed up here. */
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, randomBytes, scrypt, sign, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, lstat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
const domain = Buffer.from('Sicara companion root v1 · testnet only');
type Envelope = { version: 1; network: 'zcash-testnet'; mode: 'active' | 'recovery-only'; salt: string; iv: string; tag: string; ciphertext: string };
export type LocalIdentity = { seed: Buffer; publicKey: string; fingerprint: string; mode: Envelope['mode']; recoverySign: (bytes: Buffer) => string; destroy: () => void; sign: (bytes: Buffer) => string };
export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export async function privateRead(path: string, max = 32_768) {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW); try { const s = await f.stat(); if (!s.isFile() || s.size > max || (s.mode & 0o077) !== 0 || process.getuid && s.uid !== process.getuid()) throw new Error('Unsafe local file'); return await f.readFile(); } finally { await f.close(); }
}
export async function privateSave(path: string, bytes: Buffer | string) {
  const f = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); try { await f.writeFile(bytes); await f.sync(); } finally { await f.close(); } const d = await open(dirname(path), 'r'); try { await d.sync(); } finally { await d.close(); }
}
export async function privateDirectory(path: string) { await mkdir(path, { recursive: true, mode: 0o700 }); const s = await lstat(path); if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077) !== 0) throw new Error('Unsafe local directory'); }
function envelope(bytes: Buffer): Envelope {
  if (bytes.length > 4096) throw new Error('Invalid backup'); const v = JSON.parse(bytes.toString());
  if (!v || Object.keys(v).sort().join(',') !== 'ciphertext,iv,mode,network,salt,tag,version' || v.version !== 1 || v.network !== 'zcash-testnet' || !['active', 'recovery-only'].includes(v.mode) || ![[v.salt, 32], [v.iv, 24], [v.tag, 32], [v.ciphertext, 128]].every(([s, n]) => typeof s === 'string' && s.length === n && /^[a-f0-9]+$/.test(s))) throw new Error('Invalid backup'); return v;
}
function aad(mode: Envelope['mode']) { return Buffer.concat([domain, Buffer.from(mode)]); }
async function key(password: Buffer, salt: Buffer) { if (password.length < 16 || password.length > 512) throw new Error('Use a password of at least 16 bytes'); return new Promise<Buffer>((resolve, reject) => scrypt(password, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, result) => error ? reject(error) : resolve(result))); }
async function seal(seed: Buffer, password: Buffer, mode: Envelope['mode']) {
  const salt = randomBytes(16), iv = randomBytes(12), k = await key(password, salt); try { const c = createCipheriv('aes-256-gcm', k, iv); c.setAAD(aad(mode)); const ciphertext = Buffer.concat([c.update(seed), c.final()]); return Buffer.from(JSON.stringify({ version: 1, network: 'zcash-testnet', mode, salt: salt.toString('hex'), iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex'), ciphertext: ciphertext.toString('hex') } satisfies Envelope)); } finally { k.fill(0); }
}
export async function unlock(bytes: Buffer, password: Buffer): Promise<LocalIdentity> {
  const v = envelope(bytes), k = await key(password, Buffer.from(v.salt, 'hex')); let seed: Buffer;
  try { const d = createDecipheriv('aes-256-gcm', k, Buffer.from(v.iv, 'hex')); d.setAAD(aad(v.mode)); d.setAuthTag(Buffer.from(v.tag, 'hex')); seed = Buffer.concat([d.update(Buffer.from(v.ciphertext, 'hex')), d.final()]); } finally { k.fill(0); }
  if (seed.length !== 64) throw new Error('Invalid root');
  const secret = createHash('sha256').update('sicara-local-consent-ed25519-v1').update(seed).digest();
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), secret]);
  const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }); secret.fill(0); der.fill(0);
  const publicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('hex'); let live = true;
  return { seed, publicKey, fingerprint: sha256(Buffer.from(publicKey, 'hex')), mode: v.mode, recoverySign(bytes) { if (!live || v.mode !== 'recovery-only') throw new Error('Recovery identity required'); return sign(null, Buffer.concat([Buffer.from('sicara-recovery-only-v1:'), bytes]), privateKey).toString('hex'); }, destroy() { live = false; seed.fill(0); }, sign(bytes) { if (!live || v.mode !== 'active') throw new Error('Identity locked or recovery-only'); return sign(null, bytes, privateKey).toString('hex'); } };
}
export async function createVault(home: string, password: Buffer) { await privateDirectory(home); const seed = randomBytes(64); try { await privateSave(join(home, 'root.vault'), await seal(seed, password, 'active')); } finally { seed.fill(0); } }
export async function openVault(home: string, password: Buffer) { return unlock(await privateRead(join(home, 'root.vault')), password); }
export async function exportBackup(home: string, destination: string, password: Buffer) {
  const bytes = await privateRead(join(home, 'root.vault')), identity = await unlock(bytes, password); try {
    await privateSave(destination, bytes); const recovered = await unlock(await privateRead(destination), password); try { if (recovered.fingerprint !== identity.fingerprint || !recovered.seed.equals(identity.seed)) throw new Error('Backup mismatch'); } finally { recovered.destroy(); }
    const message = Buffer.from(JSON.stringify({ version: 1, fingerprint: identity.fingerprint, vaultHash: sha256(bytes), backupVerified: true }));
    await privateSave(join(home, 'backup-verified.json'), JSON.stringify({ message: message.toString('hex'), signature: identity.sign(message) }));
  } finally { identity.destroy(); }
}
export async function requireBackup(home: string, identity: LocalIdentity) {
  const v = JSON.parse((await privateRead(join(home, 'backup-verified.json'))).toString()), message = Buffer.from(v.message, 'hex'), expected = Buffer.from(JSON.stringify({ version: 1, fingerprint: identity.fingerprint, vaultHash: sha256(await privateRead(join(home, 'root.vault'))), backupVerified: true }));
  if (!message.equals(expected) || !verify(null, message, createPublicKey({ key: Buffer.from(identity.publicKey, 'hex'), format: 'der', type: 'spki' }), Buffer.from(v.signature, 'hex'))) throw new Error('Verified backup required');
}
export async function restoreVault(home: string, backup: string, password: Buffer) {
  const recovered = await unlock(await privateRead(backup), password); try { await privateDirectory(home); await privateSave(join(home, 'root.vault'), await seal(recovered.seed, password, 'recovery-only')); } finally { recovered.destroy(); }
}
export async function vaultStatus(home: string): Promise<'not-created' | 'locked' | 'recovery-only'> { try { return envelope(await privateRead(join(home, 'root.vault'))).mode === 'active' ? 'locked' : 'recovery-only'; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'not-created'; throw e; } }
