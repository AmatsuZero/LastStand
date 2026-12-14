import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CliError } from '../errors.js';

// Every project shares one Drive root. Serialize even across local worktrees.
const defaultRoot = join(homedir(), '.cache', 'laststand-video-studio');
const busy = () => new CliError('Drive sync already running. Retry after it finishes.');

function release(directory, owner) {
  unlinkSync(join(directory, owner));
  try { rmdirSync(directory); }
  catch (error) {
    // Another process can atomically replace an empty directory after unlink.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function acquire(directory, candidate) {
  try {
    renameSync(candidate, directory);
  } catch (error) {
    if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    const owners = readdirSync(directory);
    const match = /^([1-9]\d*)-[a-f0-9-]+$/.exec(owners[0]);
    if (owners.length !== 1 || !match) throw busy();
    try { process.kill(Number(match[1]), 0); }
    catch (probe) {
      if (probe.code !== 'ESRCH') throw busy();
      // Remove only the observed dead owner's unique marker, never a successor.
      try {
        release(directory, owners[0]);
        renameSync(candidate, directory);
        return;
      } catch { throw busy(); }
    }
    throw busy();
  }
}

export async function withSyncLock(job, root = defaultRoot) {
  const owner = process.pid + '-' + randomUUID();
  const directory = join(root, 'drive.lock');
  const candidate = directory + '.' + owner;
  mkdirSync(candidate, { recursive: true, mode: 0o700 });
  writeFileSync(join(candidate, owner), '', { flag: 'wx', mode: 0o600 });
  try { acquire(directory, candidate); }
  catch (error) {
    release(candidate, owner);
    throw error;
  }
  try { return await job(); }
  finally { release(directory, owner); }
}
