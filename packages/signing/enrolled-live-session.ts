/** Client process only. Canonical alias points to state included in its full journal backup. */
import { join, resolve } from 'node:path';
import { lstat, realpath, rename, symlink, readdir } from 'node:fs/promises';
import { createPublicKey, verify } from 'node:crypto';
import { enrolledRole, enrollmentContext, checkEnrollmentAgreement } from '../custody/enrollment';
import { privateRead, type LocalIdentity } from '../custody/companion-vault';
import { journalOperation, assertJournalReady } from '../custody/loan-journal';
import {nativeCall} from '../shared/native-process';
import { sensitiveNative } from '../shared/sensitive-native';
export type LenderPublic = { body: string; signature: string };
export async function enrolledLenderPublic(home: string, binary: string, identity: LocalIdentity): Promise<LenderPublic> {
  const r = await enrolledRole(home, identity); await checkEnrollmentAgreement(home, identity); if (r.role !== 'lender' || r.enrollment.purpose !== 'custody' || identity.mode !== 'active') throw new Error('Lender identity required');
  const value = await nativeCall(binary, ['--enrolled-lender-public'], { seed: identity.seed.toString('hex'), context: enrollmentContext(r.enrollment) }); const body = JSON.stringify({ version: 1, session: r.enrollment.loan, context: enrollmentContext(r.enrollment), ...value }); return { body, signature: identity.sign(Buffer.from(body)) };
}
export function verifyEnrolledLender(packet: LenderPublic, session: string, context: string, publicIdentity: string) {
  if (!packet || Object.keys(packet).sort().join(',') !== 'body,signature' || typeof packet.body !== 'string' || packet.body.length > 2048 || !/^[a-f0-9]{128}$/.test(packet.signature) || !verify(null, Buffer.from(packet.body), createPublicKey({ key: Buffer.from(publicIdentity, 'hex'), type: 'spki', format: 'der' }), Buffer.from(packet.signature, 'hex'))) throw new Error('Lender descriptor signature rejected');
  const v = JSON.parse(packet.body); if (Object.keys(v).sort().join(',') !== 'address,broadcastEnabled,context,network,publicKey,session,version' || v.version !== 1 || v.session !== session || v.context !== context || v.network !== 'zcash-testnet' || v.broadcastEnabled !== false || !/^0[23][a-f0-9]{64}$/.test(v.publicKey) || !/^tm[1-9A-HJ-NP-Za-km-z]{33}$/.test(v.address)) throw new Error('Lender descriptor changed'); return v as { publicKey: string; address: string };
}
export function verifyEnrolledSessionHeaders(session: Record<string, unknown>, enrollment: Record<string, unknown>, loan: string, context: string) {
  if (session.version !== 1 || session.id !== loan || session.sealedEnrollment !== true || enrollment.version !== 1 || enrollment.session !== loan || enrollment.context !== context || enrollment.publicDepositsEnabled !== false || enrollment.independentOperators !== false) throw new Error('Enrolled native session changed');
}
export async function assertEnrolledAlias(root: string, home: string, identity: LocalIdentity) {
  const r = await enrolledRole(home, identity); if (r.role !== 'client') throw new Error('Client only'); const alias = join(root, '.local/isolated-live', r.enrollment.loan), target = resolve(home, 'live'); const stat = await lstat(alias); if (!stat.isSymbolicLink() || await realpath(alias) !== target) throw new Error('Enrolled client alias changed');
  const s = JSON.parse((await privateRead(join(target, 'session.json'))).toString()), p = JSON.parse((await privateRead(join(target, 'public/enrollment.json'))).toString()); verifyEnrolledSessionHeaders(s, p, r.enrollment.loan, enrollmentContext(r.enrollment)); return { session: r.enrollment.loan, directory: target };
}
export async function initializeEnrolledClient(root: string, home: string, escrowHome: string, binary: string, identity: LocalIdentity, packet: LenderPublic, minimumZats?: number) {
  await checkEnrollmentAgreement(home, identity); await checkEnrollmentAgreement(escrowHome, identity); await assertJournalReady(home, identity); await assertJournalReady(escrowHome, identity);
  const c = await enrolledRole(home, identity), e = await enrolledRole(escrowHome, identity);
  if (c.role !== 'client' || e.role !== 'client' || c.enrollment.purpose !== 'custody' || e.enrollment.purpose !== 'escrow' || c.enrollment.loan !== e.enrollment.loan || JSON.stringify(c.enrollment.participants) !== JSON.stringify(e.enrollment.participants)) throw new Error('Paired custody/escrow enrollments differ');
  const lender = verifyEnrolledLender(packet, c.enrollment.loan, enrollmentContext(c.enrollment), c.enrollment.participants[2].identity);
  return journalOperation(home, identity, { action: 'initialize-enrolled-client', escrowContext: enrollmentContext(e.enrollment), lender: packet }, async () => {
    const alias = join(root, '.local/isolated-live', c.enrollment.loan), target = join(home, 'live');
    // Neither an existing test session nor another wallet can be adopted as fallback.
    for (const path of [alias, target]) { try { await lstat(path); throw new Error('Existing enrolled session path'); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; } }
    const pin = JSON.parse((await privateRead(join(home, 'live-mode.json'))).toString());
    const result = await sensitiveNative(binary, ['--init-enrolled-session', pin.chainTrust === 'mined-anchor-second-operator' ? '--mined-anchor-route' : '--trusted-test-source'], { session: c.enrollment.loan, context: enrollmentContext(c.enrollment), ...(minimumZats !== undefined ? { minimumZats } : {}), clientSeed: identity.seed.toString('hex'), group: c.material.group, escrowGroup: e.material.group, fvk: c.material.fvk, escrowFvk: e.material.fvk, lenderPublicKey: lender.publicKey });
    if (result.session !== c.enrollment.loan || result.sealedEnrollment !== true || result.peerSharesCreated !== false || result.broadcastEnabled !== false || result.publicDepositsEnabled !== false) throw new Error('Invalid client initializer');
    for (const role of ['cosigner', 'lender']) if ((await readdir(join(alias, role))).length) throw new Error('Unexpected peer private files');
    await rename(alias, target); await symlink(resolve(target), alias, 'dir'); await assertEnrolledAlias(root, home, identity); return result;
  });
}
