import { randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { requireSafeProfile } from '../auth/login-breaker.js';
import { PortalError } from '../errors.js';
import type { BciPymePortal } from '../portal/types.js';
import { SNAPSHOT_TTL_MS } from './snapshots.js';

const selection = z.object({
  businessId: z.string().min(1), accountId: z.string().regex(/^\d+$/u),
  rut: z.string().min(1), bank: z.string().min(1), accountNumber: z.string().regex(/^\d+$/u),
  amount: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();
export type Transfer = z.infer<typeof selection>;
const warningThreshold = 300_000;
const highAmountWarning = `Amount exceeds CLP ${String(warningThreshold)}.`;

export async function transferOptions(businessId: string, portal: BciPymePortal) {
  await portal.requireAuthenticatedSession();
  const accounts = await portal.discoverAccounts(businessId);
  const recipients = await portal.listRecipients(businessId);
  return { accounts, recipients: recipients.filter(item => item.status === 'authorized') };
}

export async function runTransfer(input: {
  profile: string; root: string; action: 'prepare' | 'send'; value?: unknown;
  confirmation?: string; acceptHighAmount: boolean;
}, portal: Pick<BciPymePortal, 'requireAuthenticatedSession' | 'listRecipients' | 'prepareTransfer'>, waiting: () => void) {
  requireSafeProfile(input.profile);
  const directory = join(input.root, 'portales', 'bci-pyme', 'transfers', input.profile);
  let value = input.value;
  let file: string | undefined;
  let expires = Date.now() + SNAPSHOT_TTL_MS;
  let savedRecipient: string | undefined;
  if (input.action === 'send') {
    if (!input.confirmation || !z.uuid().safeParse(input.confirmation).success)
      throw new PortalError('CONFIRMATION_REQUIRED', 'Use the confirmation returned by transferencias prepare.');
    file = join(directory, input.confirmation);
    const raw = await readFile(file, 'utf8').catch(() => { throw new PortalError('INVALID_INPUT', 'Unknown or already consumed transfer preview. Check the bank before preparing another payment.'); });
    const snapshot = z.object({ transfer: selection, expires: z.number(), recipient: z.string() }).parse(JSON.parse(raw));
    value = snapshot.transfer;
    expires = snapshot.expires;
    savedRecipient = snapshot.recipient;
    if (expires <= Date.now()) throw new PortalError('SNAPSHOT_EXPIRED', 'The transfer preview expired.');
  }
  const parsed = selection.safeParse(value);
  if (!parsed.success) throw new PortalError('INVALID_INPUT', 'Supply businessId, accountId, rut, bank, accountNumber and a positive whole CLP amount.');
  const transfer = parsed.data;
  const highAmount = transfer.amount > warningThreshold;
  if (file && highAmount && !input.acceptHighAmount) throw new PortalError('CONFIRMATION_REQUIRED', `${highAmountWarning} Review the preview and pass --accept-high-amount.`);
  await portal.requireAuthenticatedSession();
  const matches = (await portal.listRecipients(transfer.businessId)).filter(r => r.status === 'authorized' && r.bank === transfer.bank && r.accountNumber === transfer.accountNumber && r.rut === transfer.rut);
  const recipient = matches[0];
  if (matches.length !== 1 || !recipient) throw new PortalError('INVALID_INPUT', 'Select one authorized recipient from transferencias options.');
  if (savedRecipient && savedRecipient !== JSON.stringify(recipient)) throw new PortalError('SNAPSHOT_STALE', 'The authorized recipient changed.');
  if (!portal.prepareTransfer) throw new PortalError('CONTRACT_MISMATCH', 'Transfer form adapter unavailable.');
  const send = await portal.prepareTransfer(transfer, recipient);
  if (file) {
    if (expires <= Date.now()) throw new PortalError('SNAPSHOT_EXPIRED', 'The transfer preview expired.');
    await unlink(file);
    return send(waiting);
  }
  const confirmation = randomUUID();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(join(directory, confirmation), JSON.stringify({ transfer, recipient: JSON.stringify(recipient), expires }), { mode: 0o600, flag: 'wx' });
  return { transfer, recipient, type: 'Proveedores', warning: highAmount ? highAmountWarning : null, expiresAt: new Date(expires).toISOString(), confirmation };
}
