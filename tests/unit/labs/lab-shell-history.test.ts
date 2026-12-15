import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HISTORY_COUNT_COMMAND } from '../../../src/features/labs/services/LabCheckService';

/**
 * WB-9: the terminal-quiz guess check counts lines of ~/.bash_history. Bash only writes that file when
 * the shell exits, so a command typed in the still-open ttyd shell was never seen and every answer
 * was charged the guess penalty. The lab profile script (bind-mounted into every lab container)
 * must flush history after each command.
 */
const PROFILE = resolve(__dirname, '../../../../Labs/assets/lab-shell-colors.sh');
const hasBash = spawnSync('bash', ['--version']).status === 0;

describe.skipIf(!existsSync(PROFILE) || !hasBash)('lab shell history flush (guess detection)', () => {
  it('writes a command to ~/.bash_history while the shell is still open', () => {
    const home = mkdtempSync(join(tmpdir(), 'lab-hist-'));
    try {
      const rc = join(home, 'rc.sh');
      writeFileSync(rc, `export HOME=${home}\nexport HISTFILE=${home}/.bash_history\n. ${PROFILE}\n`);
      const snapshot = join(home, 'seen');
      // Run one command, then count history lines from inside the same (still open) shell.
      const script = `ls /etc | wc -l\n${HISTORY_COUNT_COMMAND.replace('/root/.bash_history', `${home}/.bash_history`).replace('/home/*/.bash_history', '')} > ${snapshot}\nexit\n`;
      spawnSync('bash', ['--rcfile', rc, '-i'], { input: script, env: { ...process.env, HOME: home } });
      // Only the first command is flushed before the count runs; the count itself is line 2.
      expect(Number(readFileSync(snapshot, 'utf8').trim())).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
