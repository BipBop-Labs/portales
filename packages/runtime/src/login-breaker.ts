import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PortalError } from './errors.js';
import { isSafeName } from './paths.js';

/** Consecutive failed logins allowed before the breaker trips: the first attempt plus one retry. */
export const MAX_FAILED_LOGINS = 2;

export type BreakerService = 'bci-pyme' | 'sii';

export interface BreakerStatus {
  tripped: boolean;
  trippedAt: string | null;
  failedAttempts: number;
  attemptsRemaining: number;
  newLoginPermitted: boolean;
}

/**
 * Durable per-profile count of consecutive logins the portal rejected or never accepted.
 * At MAX_FAILED_LOGINS it refuses further logins until an accepted login or an explicit reset clears it.
 */
export class LoginBreaker {
  constructor(private readonly service: BreakerService, private readonly stateRoot: string) {}

  private get directory(): string {
    return join(this.stateRoot, 'portales', this.service, 'login-breakers');
  }

  private path(profile: string): string {
    if (!isSafeName(profile)) throw new PortalError('INVALID_INPUT', 'profile must be a safe local name of at most 64 characters.');
    return join(this.directory, profile);
  }

  async status(profile: string): Promise<BreakerStatus> {
    const path = this.path(profile);
    let failedAttempts = 0;
    let lastFailureAt: string | null = null;
    try {
      lastFailureAt = (await stat(path)).mtime.toISOString();
      failedAttempts = parseFailedAttempts(await readFile(path, 'utf8'));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const tripped = failedAttempts >= MAX_FAILED_LOGINS;
    return {
      tripped, trippedAt: tripped ? lastFailureAt : null, failedAttempts,
      attemptsRemaining: Math.max(0, MAX_FAILED_LOGINS - failedAttempts), newLoginPermitted: !tripped,
    };
  }

  async assertClear(profile: string): Promise<void> {
    const status = await this.status(profile);
    if (!status.tripped) return;
    throw new PortalError('ACCOUNT_BLOCKED', `Login is disabled for this profile after ${String(status.failedAttempts)} failed attempts.`, {
      recovery: {
        stage: 'preflight', reason: 'login-breaker-tripped', loginAttempted: false,
        nextAction: `Stop and tell the user. Only when the user explicitly asks for another attempt, run portales ${this.service} auth breaker reset --profile ${profile} and log in again.`,
        nextCommand: `portales ${this.service} auth breaker status --profile ${profile}`,
      },
    });
  }

  async recordFailure(profile: string): Promise<void> {
    const path = this.path(profile);
    const { failedAttempts } = await this.status(profile);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    // The leading dot keeps the temporary name outside the valid profile names.
    const temporary = join(this.directory, `.${randomUUID()}`);
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(`${JSON.stringify({ failedAttempts: failedAttempts + 1 })}\n`, 'utf8');
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  }

  async clear(profile: string): Promise<void> {
    await rm(this.path(profile), { force: true });
  }
}

/** Records written before attempts were counted, and unreadable ones, mean the breaker is tripped. */
function parseFailedAttempts(contents: string): number {
  try {
    const { failedAttempts } = JSON.parse(contents) as { failedAttempts?: unknown };
    if (typeof failedAttempts === 'number' && Number.isInteger(failedAttempts) && failedAttempts > 0) return failedAttempts;
  } catch {
    // Fall through: an unreadable record must not permit another login.
  }
  return MAX_FAILED_LOGINS;
}
