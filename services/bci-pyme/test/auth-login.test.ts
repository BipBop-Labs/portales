import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { PortalError } from '../src/errors.js';
import { LoginBreaker } from '../../../packages/runtime/src/login-breaker.js';
import { loginBciPyme, type BciCredentials } from '../src/tasks/auth-login.js';

describe('auth.login risk controls', () => {
  it('reads the exact keyring item and performs one explicit attempt', async () => {
    const read = vi.fn().mockResolvedValue(JSON.stringify({
      version: 1, rut: '999999999', password: 'synthetic-password',
    }));
    const authenticate = vi.fn().mockImplementation((
      _credentials: BciCredentials,
      submitted: () => void,
      accepted: () => void,
    ) => {
      submitted();
      accepted();
      return Promise.resolve();
    });
    const breaker = { assertClear: vi.fn(), recordFailure: vi.fn(), clear: vi.fn() };

    await expect(loginBciPyme(
      { profile: 'synthetic-profile' },
      { secrets: { read }, breaker, portal: { authenticate } },
    )).resolves.toEqual({ profile: 'synthetic-profile', authenticated: true, lastAuthenticatedStage: 'authenticated-shell' });

    expect(read).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledWith({
      service: 'cl.bipbop.portales.bci', account: 'synthetic-profile',
    });
    expect(authenticate).toHaveBeenCalledOnce();
    expect(authenticate).toHaveBeenCalledWith(
      expect.any(Object), expect.any(Function), expect.any(Function),
    );
    expect(breaker.recordFailure).not.toHaveBeenCalled();
    expect(breaker.clear).toHaveBeenCalledOnce();
  });

  it('permits one retry after a failed login and refuses the third attempt until reset', async () => {
    const root = await mkdtemp(join(tmpdir(), 'portales-breaker-synthetic-'));
    const breaker = new LoginBreaker('bci-pyme', root);
    const portal = { authenticate: vi.fn().mockImplementation((_credentials: BciCredentials, submitted: () => void) => {
      submitted();
      return Promise.reject(new PortalError('REMOTE_STATE_AMBIGUOUS', 'provider detail must not persist'));
    }) };

    const login = () => loginBciPyme(
      { profile: 'synthetic-profile' },
      { secrets: { read: vi.fn().mockResolvedValue('{"version":1,"rut":"999999999","password":"synthetic-password"}') }, breaker, portal },
    );
    await expect(login()).rejects.toMatchObject({ code: 'REMOTE_STATE_AMBIGUOUS' });
    expect(await breaker.status('synthetic-profile')).toMatchObject({ tripped: false, failedAttempts: 1, attemptsRemaining: 1 });
    await expect(login()).rejects.toMatchObject({ code: 'REMOTE_STATE_AMBIGUOUS' });
    await expect(login()).rejects.toMatchObject({ code: 'ACCOUNT_BLOCKED' });
    expect(portal.authenticate).toHaveBeenCalledTimes(2);

    const path = join(root, 'portales', 'bci-pyme', 'login-breakers', 'synthetic-profile');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const contents = await readFile(path, 'utf8');
    expect(contents).toBe('{"failedAttempts":2}\n');

    await breaker.clear('synthetic-profile');
    expect(await breaker.status('synthetic-profile')).toMatchObject({ tripped: false, failedAttempts: 0, newLoginPermitted: true });
  });

  it('keeps a breaker tripped when its record predates attempt counting', async () => {
    const root = await mkdtemp(join(tmpdir(), 'portales-breaker-synthetic-'));
    const breaker = new LoginBreaker('bci-pyme', root);
    await breaker.recordFailure('synthetic-profile');
    await writeFile(join(root, 'portales', 'bci-pyme', 'login-breakers', 'synthetic-profile'), '{"blocked":true}\n');
    await expect(breaker.assertClear('synthetic-profile')).rejects.toMatchObject({ code: 'ACCOUNT_BLOCKED' });
  });

  it('does not trip the login breaker after BCI accepted authentication', async () => {
    const breaker = { assertClear: vi.fn(), recordFailure: vi.fn(), clear: vi.fn() };
    const authenticate = vi.fn().mockImplementation((
      _credentials: BciCredentials,
      submitted: () => void,
      accepted: () => void,
    ) => {
      submitted();
      accepted();
      return Promise.reject(new PortalError('REMOTE_STATE_AMBIGUOUS', 'post-login navigation failed'));
    });

    await expect(loginBciPyme(
      { profile: 'synthetic-profile' },
      {
        secrets: { read: vi.fn().mockResolvedValue('{"version":1,"rut":"999999999","password":"synthetic-password"}') },
        breaker,
        portal: { authenticate },
      },
    )).rejects.toMatchObject({ code: 'REMOTE_STATE_AMBIGUOUS' });
    expect(breaker.recordFailure).not.toHaveBeenCalled();
  });

  it('trips the breaker when the portal returns without proving acceptance', async () => {
    const breaker = { assertClear: vi.fn(), recordFailure: vi.fn(), clear: vi.fn() };
    const authenticate = vi.fn().mockImplementation((_credentials: BciCredentials, submitted: () => void) => {
      submitted();
      return Promise.resolve();
    });

    await expect(loginBciPyme(
      { profile: 'synthetic-profile' },
      {
        secrets: { read: vi.fn().mockResolvedValue('{"version":1,"rut":"999999999","password":"synthetic-password"}') },
        breaker,
        portal: { authenticate },
      },
    )).rejects.toMatchObject({ code: 'REMOTE_STATE_AMBIGUOUS' });
    expect(breaker.recordFailure).toHaveBeenCalledOnce();
  });

  it('reports actual submission state on a timeout without exposing the underlying error', async () => {
    for (const submittedFirst of [false, true]) {
      const breaker = { assertClear: vi.fn(), recordFailure: vi.fn(), clear: vi.fn() };
      const error = Object.assign(new Error('SYNTHETIC_PRIVATE_DETAIL'), { name: 'TimeoutError' });
      const portal = { authenticate: vi.fn((_credentials: BciCredentials, submitted: () => void) => {
        if (submittedFirst) submitted();
        return Promise.reject(error);
      }) };
      const result: unknown = await loginBciPyme({ profile: 'synthetic-profile' }, {
        secrets: { read: vi.fn().mockResolvedValue('{"version":1,"rut":"999999999","password":"synthetic-password"}') }, breaker, portal,
      }).catch((value: unknown) => value);
      expect(result).toMatchObject({ code: 'READINESS_TIMEOUT', recovery: { loginAttempted: submittedFirst, safeToRetry: false } });
      expect(JSON.stringify(result)).not.toContain('SYNTHETIC_PRIVATE_DETAIL');
      expect(breaker.recordFailure).toHaveBeenCalledTimes(submittedFirst ? 1 : 0);
    }
  });

  it('a breaker prevents keyring and browser access', async () => {
    const read = vi.fn();
    const authenticate = vi.fn();
    await expect(loginBciPyme(
      { profile: 'synthetic-profile' },
      { secrets: { read }, breaker: { assertClear: vi.fn(() => { throw new PortalError('ACCOUNT_BLOCKED', 'blocked'); }), recordFailure: vi.fn(), clear: vi.fn() }, portal: { authenticate } },
    )).rejects.toMatchObject({ code: 'ACCOUNT_BLOCKED' });
    expect(read).not.toHaveBeenCalled();
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('rejects anything except the exact version-1 credential object', async () => {
    for (const value of [
      '{"version":2,"rut":"synthetic","password":"synthetic"}',
      '{"version":1,"rut":"synthetic","password":"synthetic","extra":true}',
      '{"version":1,"rut":"","password":"synthetic"}',
    ]) {
      const authenticate = vi.fn();
      await expect(loginBciPyme(
        { profile: 'synthetic-profile' },
        { secrets: { read: vi.fn().mockResolvedValue(value) }, breaker: { assertClear: vi.fn(), recordFailure: vi.fn(), clear: vi.fn() }, portal: { authenticate } },
      )).rejects.toMatchObject({ code: 'CREDENTIALS_INVALID' });
      expect(authenticate).not.toHaveBeenCalled();
    }
  });
});
