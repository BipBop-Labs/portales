import { describe, expect, it } from 'vitest';
import { describeClickObstacle } from '../src/portal/playwright-portal.js';

describe('dashboard click obstacle', () => {
  it('names the covering element without leaking its text or other attributes', () => {
    const message = `locator.click: Timeout 2000ms exceeded.
Call log:
  - <p title="SYNTHETIC PRIVATE">SYNTHETIC PRIVATE</p> from <div id="synthetic-help" class="overlay open" aria-label="SYNTHETIC PRIVATE">…</div> subtree intercepts pointer events`;
    expect(describeClickObstacle(message)).toBe('covered by p inside div#synthetic-help.overlay.open');
    expect(describeClickObstacle('  - element is not stable')).toBe('not stable');
  });
});
