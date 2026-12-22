import { describe, expect, it, vi } from 'vitest';
import { PortalError } from '../../../packages/runtime/src/errors.js';
import { runCli } from '../src/cli.js';

const READ = ['bci-pyme', 'businesses', 'list', '--profile', 'testing'];

function harness(session: () => Promise<void>, login: () => Promise<unknown>) {
  const out: string[] = [];
  const err: string[] = [];
  const portal = {
    requireAuthenticatedSession: vi.fn(session),
    discoverBusinesses: vi.fn(() => Promise.resolve([{ id: 'business-synthetic', label: 'Empresa Sintética' }])),
    close: vi.fn(() => Promise.resolve()),
  };
  const deps = { openSessionPortal: vi.fn().mockResolvedValue(portal), login: vi.fn(login), stdout: (v: string) => { out.push(v); }, stderr: (v: string) => { err.push(v); } };
  const lines = () => err.map((line) => JSON.parse(line) as { stage?: string; error?: Record<string, unknown> });
  return { portal, deps, envelope: () => JSON.parse(out.join('')) as Record<string, unknown>, stages: () => lines().flatMap((line) => line.stage ?? []), error: () => lines().find((line) => line.error)?.error };
}

const expired = () => Promise.reject(new PortalError('SESSION_EXPIRED', 'Synthetic expiry.'));

describe('session renewal in the runner', () => {
  it('logs in once after the expired browser closes, runs the read again, and reports the renewal', async () => {
    let live = false;
    const h = harness(() => live ? Promise.resolve() : expired(), () => {
      expect(h.portal.close).toHaveBeenCalledOnce();
      live = true;
      return Promise.resolve({});
    });
    expect(await runCli(READ, h.deps)).toBe(0);
    expect(h.deps.login).toHaveBeenCalledExactlyOnceWith({ profile: 'testing' });
    expect(h.envelope()).toMatchObject({ operation: 'businesses.list', sessionRenewed: true });
    expect(h.stages()).toEqual(['preflight', 'session-check', 'navigate', 'login', 'session-check', 'navigate', 'parse', 'completed']);
  });

  it('stops after one login when the session is still rejected', async () => {
    const h = harness(expired, () => Promise.resolve({}));
    expect(await runCli(READ, h.deps)).toBe(3);
    expect(h.deps.login).toHaveBeenCalledOnce();
    expect(h.deps.openSessionPortal).toHaveBeenCalledTimes(2);
    expect(h.error()).toMatchObject({ code: 'SESSION_EXPIRED', loginAttempted: true });
    expect(h.error()?.nextCommand).toMatch(/^portales runs show run_/u);
  });

  it('surfaces a failed login without running the read again', async () => {
    const h = harness(expired, () => Promise.reject(new PortalError('LOGIN_FAILED', 'Synthetic rejection.')));
    expect(await runCli(READ, h.deps)).toBe(4);
    expect(h.deps.login).toHaveBeenCalledOnce();
    expect(h.deps.openSessionPortal).toHaveBeenCalledOnce();
    expect(h.error()).toMatchObject({ code: 'LOGIN_FAILED', stage: 'login' });
  });

  it('does not log in for a failure that is not about the session', async () => {
    const h = harness(() => Promise.reject(new PortalError('READINESS_TIMEOUT', 'Synthetic timeout.')), () => Promise.resolve({}));
    expect(await runCli(READ, h.deps)).toBe(9);
    expect(h.deps.login).not.toHaveBeenCalled();
  });
});
