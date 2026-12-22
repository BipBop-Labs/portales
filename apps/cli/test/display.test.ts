import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runWithVirtualDisplayIfNeeded } from '../src/display.js';

describe('BCI virtual display regression', () => {
  it('runs Linux BCI invisibly even when the desktop has a display', async () => {
    const spawn = vi.fn(() => ({
      once(event: 'error' | 'exit', listener: ((error: Error) => void) | ((code: number, signal: null) => void)) {
        if (event === 'exit') {
          queueMicrotask(() => {
            (listener as (code: number, signal: null) => void)(0, null);
          });
        }
      },
    }));

    const result = runWithVirtualDisplayIfNeeded(
      ['bci-pyme', 'businesses', 'list', '--profile', 'default'],
      {
        env: { DISPLAY: ':1' },
        platform: 'linux',
        executable: '/synthetic/node',
        entrypoint: '/synthetic/main.js',
        spawn,
      },
    );

    expect(result).not.toBeNull();
    await expect(result).resolves.toBe(0);
    expect(spawn).toHaveBeenCalledWith(
      'xvfb-run',
      expect.arrayContaining(['-a', '/synthetic/node', '/synthetic/main.js', 'bci-pyme', 'businesses', 'list', '--profile', 'default']),
      { stdio: ['inherit', 'inherit', 'inherit', 2], env: { DISPLAY: ':1', PORTALES_XVFB_ACTIVE: '1' }, detached: true },
    );
    expect(runWithVirtualDisplayIfNeeded(['sii', 'auth', 'status'], {
      env: {}, platform: 'linux', spawn,
    })).toBeNull();
    expect(runWithVirtualDisplayIfNeeded(['bci-pyme', 'auth', 'setup'], {
      env: { DISPLAY: ':1' }, platform: 'linux', spawn,
    })).toBeNull();
    expect(runWithVirtualDisplayIfNeeded(['bci-pyme', 'businesses', 'list'], {
      env: { PORTALES_XVFB_ACTIVE: '1' }, platform: 'linux', spawn,
    })).toBeNull();
  });

  it('keeps events out of STDOUT when xvfb-run merges STDERR into it', async () => {
    const entrypoint = join(await mkdtemp(join(tmpdir(), 'portales-synthetic-display-')), 'main.cjs');
    await writeFile(entrypoint, "process.stdout.write('envelope'); process.stderr.write('event');");
    let command: string[] = [];
    const spawn = (_: string, args: string[]) => { command = args.slice(1); return new EventEmitter(); };
    void runWithVirtualDisplayIfNeeded(['bci-pyme', 'businesses', 'list'], {
      env: {}, platform: 'linux', entrypoint, spawn, signalSource: new EventEmitter(),
    });
    const merged = spawnSync('sh', ['-c', '"$@" 2>&1', 'sh', ...command], { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], encoding: 'utf8' });
    expect(merged.output[1]).toBe('envelope');
    expect(merged.output[3]).toBe('event');
  });

  it('forwards termination to the complete Xvfb process group', async () => {
    const child = new EventEmitter() as EventEmitter & { pid: number };
    child.pid = 321;
    const signalSource = new EventEmitter();
    const killProcessGroup = vi.fn();
    const result = runWithVirtualDisplayIfNeeded(['bci-pyme', 'businesses', 'list'], {
      env: {},
      platform: 'linux',
      executable: '/synthetic/node',
      entrypoint: '/synthetic/main.js',
      spawn: vi.fn(() => child),
      signalSource,
      killProcessGroup,
    });

    signalSource.emit('SIGTERM');
    signalSource.emit('SIGTERM');
    expect(killProcessGroup).toHaveBeenCalledTimes(2);
    expect(killProcessGroup).toHaveBeenNthCalledWith(1, -321, 'SIGTERM');
    expect(killProcessGroup).toHaveBeenNthCalledWith(2, -321, 'SIGTERM');
    child.emit('exit', null, 'SIGTERM');
    await expect(result).resolves.toBe(143);
    expect(signalSource.listenerCount('SIGINT')).toBe(0);
    expect(signalSource.listenerCount('SIGTERM')).toBe(0);
  });

  it('maps Xvfb launch failures to the stable CLI error contract', async () => {
    const child = new EventEmitter();
    const signalSource = new EventEmitter();
    const writes: string[] = [];
    const result = runWithVirtualDisplayIfNeeded(['bci-pyme', 'businesses', 'list'], {
      env: {},
      platform: 'linux',
      executable: '/synthetic/node',
      entrypoint: '/synthetic/main.js',
      spawn: vi.fn(() => child),
      signalSource,
      stderr: (value) => writes.push(value),
    });

    child.emit('error', new Error('spawn xvfb-run ENOENT /private/internal/path'));
    child.emit('exit', 1, null);

    await expect(result).resolves.toBe(1);
    expect(JSON.parse(writes[0] ?? '')).toMatchObject({ error: { code: 'BROWSER_LAUNCH_FAILED', nextCommand: 'portales doctor bci-pyme --json' } });
    expect(writes[0]).not.toContain('ENOENT');
    expect(writes[0]).not.toContain('/private/internal/path');
    expect(signalSource.listenerCount('SIGINT')).toBe(0);
    expect(signalSource.listenerCount('SIGTERM')).toBe(0);
  });
});
