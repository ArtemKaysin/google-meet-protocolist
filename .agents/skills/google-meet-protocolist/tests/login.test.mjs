import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// Exercise the real CLI orchestration without Chrome, the network or real cookies.
const dataURL = source => `data:text/javascript,${encodeURIComponent(source)}`;
const playwright = dataURL(`
  import { existsSync } from 'node:fs';
  import { join } from 'node:path';
  import { setTimeout as delay } from 'node:timers/promises';
  const fixture = process.env.PROTOCOLIST_FIXTURE_CASE;
  const storeFile = join(process.env.GOOGLE_MEET_PROTOCOLIST_HOME, 'fixture-snapshot.json');
  const hasSavedSession = ['saved-session', 'stale-drive', 'stale-calendar', 'rotated-session', 'expired-during-read'].includes(fixture);
  let calendarOpened = fixture === 'saved-session';
  let browserOpened = false;
  let browserClosed = false;
  const reply = (status, location, body = '') => ({ status: () => status, dispose: async () => {},
    headers: () => location ? { location } : { 'content-type': 'text/html' }, text: async () => body });
  function week(email, calendar = email) {
    const initial = [];
    if (email) initial[0] = ['synthetic-account-key', '1000', email, email, []];
    initial[39] = [null, [[null, []], null, [null, [[null, [calendar, ['Calendar']]]]], null, [null, []]]];
    return '<script id="initialdata">' + JSON.stringify(initial) + '</script>';
  }
  function http(standalone) {
    return {
      post: async () => {
        if (standalone && !browserOpened && fixture === 'stale-drive') {
          return { ...reply(200), json: async () => ['gaia.l.a.r', []] };
        }
        const email = standalone && fixture === 'wrong-account' ? 'other@example.invalid' : 'user@example.invalid';
        const row = ['gaia.l.a', null, null, email];
        return { ...reply(200), json: async () => ['gaia.l.a.r', [row]] };
      },
      get: async (url) => {
        const parsed = new URL(url);
        const scenario = standalone && fixture;
        if (parsed.pathname === '/timedtext') {
          if (scenario === 'expired-during-read') {
            console.error('fixture-timedtext:' + parsed.searchParams.get('id'));
            if (!browserClosed && parsed.searchParams.get('id') === 'expired_file') return reply(401);
          }
          return reply(200, null, JSON.stringify({ events: [{ tStartMs: 1000, segs: [{ utf8: 'Fixture caption' }] }] }));
        }
        if (parsed.hostname !== 'calendar.google.com') return reply(200);
        if (fixture === 'drive-only') throw new Error('A Drive command must never request Calendar');
        if (!calendarOpened || scenario === 'calendar-denied') return reply(302, 'https://accounts.google.com/ServiceLogin');
        if (parsed.pathname.endsWith('/htmlembed')) return reply(200, null, '<div class="view-agenda"></div>');
        if (scenario === 'other-slot' && parsed.pathname.startsWith('/calendar/u/0/r')) {
          return reply(302, parsed.pathname.replace('/u/0/', '/u/1/'));
        }
        if (scenario === 'generic-html') return reply(200, null, '<html>Calendar Help</html>');
        if (scenario === 'wrong-calendar') return reply(200, null, week('other@example.invalid'));
        if (scenario === 'shared-calendar') return reply(200, null, week('other@example.invalid', 'user@example.invalid'));
        if (scenario === 'missing-identity') return reply(200, null, week(null, 'user@example.invalid'));
        return reply(200, null, week('user@example.invalid'));
      },
      dispose: async () => {}, storageState: async () => ({ cookies: fixture === 'rotated-session'
        ? [{ name: 'fresh-google-session' }] : fixture === 'saved-session' ? [{ name: 'saved-google-session' }] : [], origins: [] }),
    };
  }
  export const request = { newContext: async () => {
    if (!browserClosed && ((!hasSavedSession && !existsSync(storeFile)) || browserOpened)) {
      throw new Error('browser must be closed before verification');
    }
    if (fixture.startsWith('parallel-') && existsSync(storeFile)) calendarOpened = true;
    return http(true);
  } };
  export const chromium = { launchPersistentContext: async (path, options) => {
    if (fixture === 'saved-session') throw new Error('A valid session must be used without opening Chrome');
    if (!path.includes('Chrome') || !options.ignoreDefaultArgs.includes('--use-mock-keychain') || options.headless) {
      throw new Error('Expected a visible, persistent Chrome profile using protected storage');
    }
    browserOpened = true;
    return {
      close: async () => { if (fixture.startsWith('parallel-')) await delay(1250); browserClosed = true; },
      pages: () => [],
      request: http(false),
      storageState: async () => ({ cookies: [] }),
      newPage: async () => {
        let url = 'about:blank';
        return {
          isClosed: () => fixture === 'parallel-cancelled',
          url: () => url,
          evaluate: async () => {
            if (url !== 'about:blank') throw new Error('sign-in can navigate away');
            return 'synthetic ua';
          },
          goto: async next => {
            url = next;
            if (next.startsWith('https://calendar.google.com/')) calendarOpened = true;
          },
        };
      },
    };
  } };
`);
const store = dataURL(`
  import { readFile, writeFile } from 'node:fs/promises';
  import { join } from 'node:path';
  const fixtureFile = join(process.env.GOOGLE_MEET_PROTOCOLIST_HOME, 'fixture-snapshot.json');
  export const googleStorageState = state => state;
  export const loadSession = async () => {
    try { return JSON.parse(await readFile(fixtureFile, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return ['saved-session', 'stale-drive', 'stale-calendar', 'rotated-session', 'expired-during-read'].includes(process.env.PROTOCOLIST_FIXTURE_CASE)
      ? { userAgent: 'synthetic ua', storageState: { cookies: [{ name: 'saved-google-session' }], origins: [] } }
      : null;
  };
  export const saveSession = async (_, snapshot) => {
    await writeFile(fixtureFile, JSON.stringify(snapshot));
    console.error('fixture-session-saved');
  };
`);
const hooks = dataURL(`export async function resolve(name, context, next) {
  if (name === 'playwright-core') return { url: ${JSON.stringify(playwright)}, shortCircuit: true };
  if (name === './session-store.mjs') return { url: ${JSON.stringify(store)}, shortCircuit: true };
  return next(name, context);
}`);
const preload = dataURL(`import { register } from 'node:module';
  Object.defineProperty(process, 'platform', { value: 'win32' });
  register(${JSON.stringify(hooks)});
`);
const cli = fileURLToPath(new URL('../scripts/google-meet-http.mjs', import.meta.url));
const cliArgs = (command, args) => ['--import', preload, cli, command, '--account', 'user@example.invalid', ...args];
const cliOptions = (scenario, home) => ({
  env: { ...process.env, PROTOCOLIST_FIXTURE_CASE: scenario, GOOGLE_MEET_PROTOCOLIST_HOME: home },
  encoding: 'utf8', timeout: 15000,
});

function run(scenario, command = 'login', ...args) {
  const home = mkdtempSync(join(tmpdir(), 'protocolist-login-'));
  try {
    return spawnSync(process.execPath, cliArgs(command, args), cliOptions(scenario, home));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
const dateRange = ['--from', '2026-11-23T00:00:00Z', '--to', '2026-11-24T00:00:00Z', '--time-zone', 'UTC'];

test('Windows login opens Calendar in the same browser before validating and storing the session', () => {
  const result = run('success');
  assert.equal(result.status, 0, result.stderr ?? result.error?.code);
  assert.equal(JSON.parse(result.stdout).state, 'session_ready');
  assert.match(result.stderr, /calendar_opened/);
  assert.match(result.stderr, /fixture-session-saved/);
});

test('a Calendar login redirect in standalone HTTP prevents explicit login from succeeding', () => {
  const result = run('calendar-denied');
  assert.equal(result.status, 3, result.stderr ?? result.error?.code);
  assert.equal(JSON.parse(result.stdout).state, 'standalone_calendar_unverified');
  assert.doesNotMatch(result.stderr, /fixture-session-saved/);
});

test('a different Google account in standalone HTTP is never saved', () => {
  const result = run('wrong-account');
  assert.equal(result.status, 3, result.stderr ?? result.error?.code);
  assert.equal(JSON.parse(result.stdout).googleState, 'account_mismatch');
  assert.doesNotMatch(result.stderr, /fixture-session-saved/);
});

for (const scenario of ['generic-html', 'other-slot', 'wrong-calendar', 'shared-calendar', 'missing-identity']) {
  test(`login rejects an unverified Calendar response (${scenario})`, () => {
    const result = run(scenario);
    assert.equal(result.status, 3, result.stderr ?? result.error?.code);
    assert.equal(JSON.parse(result.stdout).state, 'standalone_calendar_unverified');
    assert.doesNotMatch(result.stderr, /fixture-session-saved/);
  });
}

test('Windows list restores Calendar access using the saved Drive session and retries the search', () => {
  const result = run('stale-calendar', 'list', ...dateRange);
  assert.equal(result.status, 0, result.stderr ?? result.error?.code);
  assert.equal(JSON.parse(result.stdout).state, 'ready');
  assert.match(result.stderr, /calendar_opened/);
  assert.match(result.stderr, /fixture-session-saved/);
});

test('list reports that sign-in is needed without opening Chrome when login is disabled', () => {
  const result = run('stale-calendar', 'list', ...dateRange, '--no-login');
  assert.equal(result.status, 3, result.stderr ?? result.error?.code);
  assert.deepEqual(JSON.parse(result.stdout), { state: 'session_required' });
  assert.equal(result.stderr, '');
});

test('captions can sign in to Drive and read a track without Calendar access', () => {
  const result = run('drive-only', 'captions', '--file-id', 'fixture_file');
  assert.equal(result.status, 0, result.stderr ?? result.error?.code);
  const output = JSON.parse(result.stdout);
  assert.equal(output.state, 'ready');
  assert.equal(output.rows[0].text, 'Fixture caption');
  assert.doesNotMatch(result.stderr, /calendar_opened/);
  assert.match(result.stderr, /fixture-session-saved/);
});

test('login uses an already verified session without opening Chrome', () => {
  const result = run('saved-session');
  assert.equal(result.status, 0, result.stderr ?? result.error?.code);
  assert.equal(JSON.parse(result.stdout).state, 'session_ready');
  assert.equal(result.stderr, '');
});

test('login opens the dedicated persistent Chrome profile when Google asks to sign in again', () => {
  const result = run('stale-drive');
  assert.equal(result.status, 0, result.stderr ?? result.error?.code);
  assert.equal(JSON.parse(result.stdout).state, 'session_ready');
  assert.match(result.stderr, /fixture-session-saved/);
});

test('successful Drive requests persist an updated session without Chrome', () => {
  const result = run('rotated-session', 'captions', '--file-id', 'fixture_file');
  assert.equal(result.status, 0, result.stderr ?? result.error?.code);
  assert.equal(JSON.parse(result.stdout).state, 'ready');
  assert.match(result.stderr, /fixture-session-saved/);
  assert.doesNotMatch(result.stderr, /browser_opened/);
});

test('Drive recovery retries only the files requiring sign-in', () => {
  const result = run('expired-during-read', 'captions', '--file-id', 'valid_file', '--file-id', 'expired_file');
  assert.equal(result.status, 0, result.stderr ?? result.error?.code);
  assert.equal(JSON.parse(result.stdout).state, 'ready');
  assert.equal(result.stderr.match(/fixture-timedtext:valid_file/g)?.length, 1);
  assert.equal(result.stderr.match(/fixture-timedtext:expired_file/g)?.length, 2);
  assert.equal(result.stderr.match(/browser_opened/g)?.length, 1);
});

for (const [scenario, state] of [['parallel-login', 'session_ready'], ['parallel-cancelled', 'login_cancelled']]) {
  test(`parallel commands share one Chrome window and its ${state} outcome`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'protocolist-login-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const login = () => new Promise(resolve => {
      execFile(process.execPath, cliArgs('login', []), cliOptions(scenario, home),
        (error, stdout, stderr) => resolve({ error, stdout, stderr }));
    });
    const results = await Promise.all([login(), login()]);
    for (const { error, stdout, stderr } of results) {
      assert.equal(error?.code ?? 0, state === 'session_ready' ? 0 : 3, stderr);
      assert.equal(JSON.parse(stdout).state, state);
    }
    assert.equal(results.map(result => result.stderr).join('\n').match(/browser_opened/g)?.length, 1);
    assert.equal(results.filter(result => /waiting_for_shared_session/.test(result.stderr)).length, 1);
  });
}
