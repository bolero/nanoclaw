import { describe, expect, it } from 'vitest';

import { isOwnerOnlyAction } from './primitive.js';

describe('isOwnerOnlyAction', () => {
  it('matches cli_command frames for ops commands', () => {
    expect(isOwnerOnlyAction('cli_command', { frame: { command: 'ops redeploy-stack' } })).toBe(true);
    expect(isOwnerOnlyAction('cli_command', { frame: { command: 'ops-remove-stack' } })).toBe(true);
    expect(isOwnerOnlyAction('cli_command', { frame: { command: 'ops update-containers' } })).toBe(true);
    expect(isOwnerOnlyAction('cli_command', { frame: { command: 'groups restart' } })).toBe(false);
    expect(isOwnerOnlyAction('install_packages', { packages: ['jq'] })).toBe(false);
  });
});
