import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { getGitMetadata } from './sync.js';

it('reads the checked-out commit, branch and author without requiring a branch name', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'buoy-metadata-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    expect(getGitMetadata(cwd)).toEqual({});
    git('init', '-q', '-b', 'team/topic');
    expect(getGitMetadata(cwd)).toEqual({});
    git('-c', 'user.name=Test Author', '-c', 'user.email=example@example.com', 'commit', '--allow-empty', '-qm', 'base');
    const commitSha = git('rev-parse', 'HEAD');
    const expected = { commitSha, branch: 'team/topic', author: 'Test Author <example@example.com>' };
    expect(getGitMetadata(cwd)).toEqual(expected);
    git('checkout', '-q', '--detach');
    expect(getGitMetadata(cwd)).toEqual({ ...expected, branch: 'HEAD' });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
