import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runTransfer } from '../src/tasks/transferencias.js';

it.each([300_000, 300_001])('requires one fresh confirmation and applies the warning threshold for %i CLP', async amount => {
  const root = await mkdtemp(join(tmpdir(), 'synthetic-transfer-'));
  const recipient = { status: 'authorized' as const, rut: 'synthetic-id', name: 'Synthetic Supplier', bank: 'Synthetic Bank', accountNumber: '000001', email: '', alias: 'Synthetic' };
  const send = vi.fn(() => Promise.resolve({ verified: true as const, operationNumber: '000' }));
  const portal = { requireAuthenticatedSession: async () => {}, listRecipients: () => Promise.resolve([recipient]), prepareTransfer: () => Promise.resolve(send) };
  const input = { root, profile: 'synthetic', acceptHighAmount: false };
  try {
    const preview = await runTransfer({ ...input, action: 'prepare', value: { businessId: 'synthetic', accountId: '000002', rut: recipient.rut, bank: recipient.bank, accountNumber: recipient.accountNumber, amount } }, portal, () => {});
    if (!('confirmation' in preview)) throw new Error('Expected a preview');
    const execute = (acceptHighAmount: boolean) => runTransfer({ ...input, action: 'send', confirmation: preview.confirmation, acceptHighAmount }, portal, () => {});
    expect(send).not.toHaveBeenCalled();
    if (amount > 300_000) {
      expect(preview.warning).toBeTruthy();
      await expect(execute(false)).rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    } else {
      expect(preview.warning).toBeNull();
    }
    await execute(amount > 300_000);
    await expect(execute(true)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
