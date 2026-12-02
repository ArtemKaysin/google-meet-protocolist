import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function accountPaths(account) {
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA : join(homedir(), 'Library', 'Application Support');
  const configured = process.env.GOOGLE_MEET_PROTOCOLIST_HOME;
  if (!configured && !base) throw new Error('Google session storage requires LOCALAPPDATA.');
  const root = resolve(configured ?? join(base, 'GoogleMeetProtocolist'));
  const key = createHash('sha256').update(account).digest('hex');
  return { root, file: join(root, key + '.dpapi'), profile: join(root, 'Chrome', key),
    lock: join(root, key + '.lock'), loginResult: join(root, key + '.login-result') };
}

async function listLock(path) {
  try {
    return await readdir(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function removeEmptyLock(path) {
  try {
    await rmdir(path);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

async function releaseLock(path, owner) {
  try {
    await unlink(join(path, owner));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  await removeEmptyLock(path);
}

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

export async function withSessionLock(account, action, { onWait, timeout = 12 * 60_000 } = {}) {
  const { root, lock } = accountPaths(account);
  const owner = process.pid + '-' + randomUUID();
  const prepared = join(root, owner + '.claim');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(prepared, { mode: 0o700 });
  let pending = true;
  let announced = false;
  let blockedWithoutOwner = false;
  const deadline = Date.now() + timeout;
  try {
    // Publish the directory and its owner together. A live claim is always nonempty.
    await writeFile(join(prepared, owner), '', { flag: 'wx', mode: 0o600 });
    while (true) {
      try {
        await rename(prepared, lock);
        pending = false;
        break;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        const entries = await listLock(lock);
        if (entries === null || !entries.length) {
          if (entries === null && ['EPERM', 'EACCES'].includes(error.code)) {
            if (blockedWithoutOwner) throw error;
            blockedWithoutOwner = true;
          }
          await removeEmptyLock(lock);
        } else {
          blockedWithoutOwner = false;
          const pid = entries.length === 1 && entries[0].match(/^([1-9]\d*)-[a-f\d-]{36}$/i)?.[1];
          if (!pid) throw new Error('The Google session lock has an unexpected format.');
          if (!isProcessRunning(Number(pid))) {
            await releaseLock(lock, entries[0]);
          } else if (!announced) {
            announced = true;
            onWait?.();
          }
        }
      }
      if (Date.now() >= deadline) return { result: { state: 'session_lock_timed_out' } };
      await delay(250);
    }
    return await action();
  } finally {
    await releaseLock(pending ? prepared : lock, owner);
    if (pending) await removeEmptyLock(prepared);
  }
}

export async function lastLoginAttempt(account) {
  try {
    return JSON.parse(await readFile(accountPaths(account).loginResult, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// Call only while holding the account lock. This record contains only an outcome, never credentials.
export async function recordLoginAttempt(account, result) {
  const { root, loginResult } = accountPaths(account);
  const id = randomUUID();
  const temporary = join(root, id + '.result');
  try {
    await writeFile(temporary, JSON.stringify({ id, result }), { flag: 'wx', mode: 0o600 });
    await rename(temporary, loginResult);
  } finally {
    await unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
