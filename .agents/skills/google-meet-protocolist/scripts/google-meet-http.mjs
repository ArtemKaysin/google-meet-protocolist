import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { chromium, request } from 'playwright-core';
import { calendarWeekMatchesAccount, calendarWindow, readCalendar } from './calendar-http.mjs';
import { checkGoogleSession, readDrive } from './drive-http.mjs';
import { driveReference, findDriveVideos } from './drive-search.mjs';
import { accountPaths, lastLoginAttempt, recordLoginAttempt, withSessionLock } from './session-coordination.mjs';
import { googleStorageState, loadSession, saveSession } from './session-store.mjs';

const driveHome = 'https://drive.google.com/drive/u/0/my-drive';
const calendarHome = 'https://calendar.google.com/calendar/u/0/r';
const commands = new Set(['status', 'login', 'list', 'videos', 'metadata', 'captions']);
const report = value => console.log(JSON.stringify(value));
const progress = value => console.error(JSON.stringify(value));

async function openRequest(session, account) {
  const http = await request.newContext(session);
  const result = await checkGoogleSession(http, account);
  if (result.state === 'session_ready') return { http, result, snapshot: session };
  await http.dispose();
  return { result };
}

async function calendarSession(http, account) {
  const monday = new Date();
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  let url = new URL(calendarHome + '/week/' + monday.toISOString().slice(0, 10).replaceAll('-', '/'));
  for (let i = 0; i < 5; i++) {
    let response;
    try {
      response = await http.get(url.href, { maxRedirects: 0, timeout: 10_000 });
      const status = response.status();
      const headers = response.headers();
      if (status === 200 && /^text\/html\b/i.test(headers['content-type'] ?? '')) {
        return calendarWeekMatchesAccount(await response.text(), account) ? 'ready' : 'unavailable';
      }
      if (status === 401) return 'session_required';
      if (status < 300 || status >= 400 || !headers.location) return 'unavailable';
      const next = new URL(headers.location, url);
      if (next.origin === 'https://accounts.google.com') return 'session_required';
      if (next.origin !== 'https://calendar.google.com' || !next.pathname.startsWith('/calendar/u/0/r/') ||
          next.searchParams.has('authuser')) return 'unavailable';
      url = next;
    } catch { return 'unavailable'; }
    finally { await response?.dispose(); }
  }
  return 'unavailable';
}

async function signIn(account, verifyCalendar) {
  let context;
  try {
    context = await chromium.launchPersistentContext(accountPaths(account).profile, {
      channel: 'chrome',
      headless: false,
      ignoreDefaultArgs: ['--password-store=basic', '--use-mock-keychain'],
    });
  } catch {
    return { result: { state: 'browser_launch_failed' } };
  }
  let state;
  try {
    const page = context.pages()[0] ?? await context.newPage();
    // Read the user agent before sign-in redirects can destroy the page context.
    const userAgent = await page.evaluate(() => navigator.userAgent);
    await page.goto(driveHome, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
    progress({ state: 'browser_opened', account, signInPage: page.url().startsWith('https://accounts.google.com/') });
    const deadline = Date.now() + 10 * 60_000;
    let calendarOpened = false;
    while (!page.isClosed() && Date.now() < deadline) {
      const check = await checkGoogleSession(context.request, account);
      if (check.state === 'session_ready') {
        if (verifyCalendar) {
          if (!calendarOpened) {
            calendarOpened = true;
            await page.goto(calendarHome, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {});
            progress({ state: 'calendar_opened', signInPage: page.url().startsWith('https://accounts.google.com/') });
          }
          const calendar = await calendarSession(context.request, account);
          if (calendar === 'unavailable') return { result: { state: 'browser_calendar_unverified' } };
          if (calendar !== 'ready') { await delay(2500); continue; }
        }
        state = {
          userAgent,
          storageState: googleStorageState(await context.storageState()),
        };
        break;
      }
      await delay(2500);
    }
    if (!state) {
      return { result: { state: page.isClosed() ? 'login_cancelled' : 'login_timed_out' } };
    }
  } finally {
    await context.close();
  }

  const verified = await openRequest(state, account);
  if (!verified.http) return { result: { state: 'standalone_session_unverified', googleState: verified.result.state } };
  try {
    if (verifyCalendar && await calendarSession(verified.http, account) !== 'ready') {
      await verified.http.dispose();
      return { result: { state: 'standalone_calendar_unverified' } };
    }
    verified.snapshot = {
      userAgent: state.userAgent,
      storageState: googleStorageState(await verified.http.storageState()),
    };
    await saveSession(account, verified.snapshot);
    return verified;
  } catch (error) {
    await verified.http.dispose();
    throw error;
  }
}

function canRestore(result) {
  return ['session_required', 'account_mismatch'].includes(result.state);
}

async function openSavedSession(account, verifyCalendar) {
  const saved = await loadSession(account);
  if (!saved) return { result: { state: 'session_required' } };
  const connection = await openRequest(saved, account);
  if (!connection.http || !verifyCalendar) return connection;
  const calendar = await calendarSession(connection.http, account);
  if (calendar === 'ready') return connection;
  await connection.http.dispose();
  return { result: { state: calendar === 'session_required' ? 'session_required' : 'standalone_calendar_unverified' } };
}

async function restoreSession(account, verifyCalendar, previousAttempt, rejectedSnapshot) {
  return withSessionLock(account, async () => {
    const currentAttempt = await lastLoginAttempt(account);
    const sharedAttempt = currentAttempt && currentAttempt.id !== previousAttempt?.id;
    const current = await openSavedSession(account, verifyCalendar);
    if (current.http) {
      if (sharedAttempt || !isDeepStrictEqual(current.snapshot, rejectedSnapshot)) return current;
      await current.http.dispose();
    } else {
      if (!canRestore(current.result)) return current;
      if (sharedAttempt) {
        return { result: currentAttempt.result.state === 'session_ready' ? current.result : currentAttempt.result };
      }
    }
    const restored = await signIn(account, verifyCalendar);
    try {
      await recordLoginAttempt(account, restored.result);
      return restored;
    } catch (error) {
      await restored.http?.dispose();
      throw error;
    }
  }, { onWait: () => progress({ state: 'waiting_for_shared_session' }) });
}

async function persistSessionUpdates(account, { http, snapshot }) {
  let updated = googleStorageState(await http.storageState());
  if (isDeepStrictEqual(updated, snapshot.storageState)) return;
  if ((await checkGoogleSession(http, account)).state !== 'session_ready') return;
  updated = googleStorageState(await http.storageState());
  await withSessionLock(account, async () => {
    // A slower command must not overwrite the snapshot saved by another one.
    if (isDeepStrictEqual(snapshot, await loadSession(account)) &&
        !isDeepStrictEqual(updated, snapshot.storageState)) {
      await saveSession(account, { userAgent: snapshot.userAgent, storageState: updated });
    }
  });
}

function readOptions() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      account: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' },
      'time-zone': { type: 'string' }, query: { type: 'string', multiple: true },
      person: { type: 'string', multiple: true }, calendar: { type: 'string', multiple: true },
      'file-id': { type: 'string', multiple: true }, file: { type: 'string', multiple: true }, language: { type: 'string' },
      folder: { type: 'string' }, 'folder-name': { type: 'string' }, recursive: { type: 'boolean' },
      offset: { type: 'string' }, limit: { type: 'string' }, 'no-login': { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  const [command] = positionals;
  if (values.help || !command) return null;
  if (!commands.has(command) || positionals.length !== 1) throw new Error('Unknown command.');
  const account = values.account?.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account ?? '')) throw new Error('Pass the expected Google email with --account.');
  if (command === 'list') calendarWindow(values.from, values.to, values['time-zone']);
  const folder = values.folder?.trim();
  const folderName = values['folder-name']?.trim();
  if (command === 'videos') {
    if (!values.query?.some(title => title.trim()) && !folder && !folderName) {
      throw new Error('Pass --query, --folder or --folder-name.');
    }
    if ((folder && (folderName || !driveReference(folder, 'folder'))) || (values.recursive && !folder && !folderName)) {
      throw new Error('Pass one valid Drive folder link, ID or name.');
    }
  }
  const files = [...(values['file-id'] ?? []).map(id => /^[A-Za-z0-9_-]{10,200}$/.test(id) ? { id } : null),
    ...(values.file ?? []).map(url => driveReference(url, 'file'))];
  if (['metadata', 'captions'].includes(command) && (!files.length || files.some(file => !file))) {
    throw new Error('Pass at least one verified --file-id or --file Drive link.');
  }
  const offset = values.offset === undefined ? 0 : Number(values.offset);
  const limit = values.limit === undefined ? null : Number(values.limit);
  if (!Number.isInteger(offset) || offset < 0 ||
      (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 250))) {
    throw new Error('Use a nonnegative --offset and a --limit between 1 and 250.');
  }
  if (values.language && !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(values.language)) {
    throw new Error('Pass a valid Google Drive track language.');
  }
  return { command, values, account, offset, limit, folder, folderName, files };
}

async function main() {
  const input = readOptions();
  if (!input) {
    console.log('google-meet-http.mjs status|login|list|videos|metadata|captions --account EMAIL');
    console.log('list --from RFC3339 --to RFC3339 --time-zone IANA [--query TITLE] [--person EMAIL] [--calendar NAME]');
    console.log('videos [--query TITLE] [--folder URL_OR_ID | --folder-name NAME] [--recursive]');
    console.log('metadata|captions [--file-id ID | --file URL] [--language ru] [--offset 0] [--limit 160]');
    return;
  }
  const { command, values, account } = input;
  const verifyCalendar = command === 'login' || command === 'list';
  const canSignIn = command !== 'status' && !values['no-login'];
  const previousAttempt = canSignIn ? await lastLoginAttempt(account) : null;
  let connection = await openSavedSession(account, command === 'login');
  let attemptedRecovery = false;
  try {
    if (!connection.http && canSignIn && canRestore(connection.result)) {
      attemptedRecovery = true;
      connection = await restoreSession(account, verifyCalendar, previousAttempt);
    }
    let result = connection.http ? await runOperation(connection, input) : connection.result;
    if (needsRecovery(result) && canSignIn && !attemptedRecovery) {
      const rejectedSnapshot = connection.snapshot;
      await connection.http?.dispose();
      connection = { result };
      connection = await restoreSession(account, verifyCalendar, previousAttempt, rejectedSnapshot);
      result = connection.http ? await runOperation(connection, input, result) : combineFailure(result, connection.result);
    }
    if (connection.http && command !== 'status' && !needsRecovery(result) &&
        ['session_ready', 'ready', 'partial', 'no_text'].includes(result.state)) {
      await persistSessionUpdates(account, connection);
    }
    if (!connection.http || needsRecovery(result) ||
        (command === 'list' && !['ready', 'partial'].includes(result.state))) process.exitCode = 3;
    report(result);
  } finally {
    await connection.http?.dispose();
  }
}

function needsRecovery(result) {
  return result.state === 'session_required' || Boolean(result.files?.some(file => file.state === 'session_required'));
}

function combineFailure(previous, failure) {
  return previous.files ? { ...previous, recovery: failure } : failure;
}

async function runOperation({ http, result }, { command, values, account, offset, limit, folder, folderName, files }, previous) {
  if (command === 'list') {
    return readCalendar(http, {
      expectedAccount: account, from: values.from, to: values.to, timeZone: values['time-zone'],
      queries: values.query, people: values.person, calendarNames: values.calendar,
    });
  }
  if (command === 'videos') {
    return findDriveVideos(http, { queries: values.query, folder, folderName, recursive: values.recursive });
  }
  if (command === 'metadata' || command === 'captions') {
    const unique = [...new Map(files.map(file => [file.id, file])).values()];
    const completed = new Map(previous?.files?.filter(file => file.state !== 'session_required').map(file => [file.fileId, file]));
    const results = await Promise.all(unique.map(({ id, resourceKey }) => completed.get(id) ?? readDrive(http, {
      fileId: id, resourceKey, mode: command, offset, limit, language: values.language,
    })));
    return results.length === 1 ? results[0] : { state: results.every(file => file.state === 'ready') ? 'ready' : 'partial', files: results };
  }
  return result;
}

main().catch(error => {
  const message = error.message?.split('\n', 1)[0] ?? 'Google Meet HTTP request failed.';
  progress({ state: 'error', message });
  process.exitCode = 1;
});
