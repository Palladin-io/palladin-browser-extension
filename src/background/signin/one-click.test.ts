import { describe, expect, it } from 'vitest';
import { ONE_CLICK_CHANNEL, isOneClickCommand, type OneClickCommand } from '@shared/messaging/one-click';
import type { ActiveTab } from '../vault/commands';
import { ENTRY_TYPE_CREDENTIAL, type EntryMetadata } from '../vault/entry-metadata';
import { EntryUsage } from '../vault/entry-usage';
import { LoginAddresses } from './login-addresses';
import { OneClickRuns, SESSION_NOTICE_INTERVAL_MS } from './one-click';

const DOC = 'a'.repeat(32);
const entry = { id: 'e1', vaultId: 'v1', type: ENTRY_TYPE_CREDENTIAL, name: 'AWS', username: 'ada', urlDomain: 'console.aws.amazon.com' } as EntryMetadata;
function setup(metadata: EntryMetadata[] = [entry], published: Record<string, string> = {}) {
  const reported: string[] = [];
  let now = 0, status: 'unlocked' | 'locked' = 'unlocked', next = 0, noticeAt: number | null = null;
  const usage = new EntryUsage(), opened: string[] = [], voted: string[] = [];
  const addresses = new LoginAddresses({ usage, now: () => now, catalog: { ready: async () => undefined, available: true, get: host => published[host] ?? null },
    reports: { schedule: async report => { voted.push(`${report.outcome} ${report.loginUrl}`); } } });
  let openable = true;
  let filled: { vaultId: string; entryId: string } | null = null;
  const runs = new OneClickRuns({ addresses, filledEntry: () => filled, openAddress: async (_source, url) => { if (openable) opened.push(url); return openable; }, now: () => now, newId: () => `run-${++next}`, getStatus: async () => status, getMetadata: async () => metadata, reportMissingPrompt: url => { reported.push(url); },
    lastSessionNotice: async () => noticeAt, rememberSessionNotice: async at => { noticeAt = at; } });
  const at = (url: string, id = 1): ActiveTab => ({ id, url, documentId: DOC, browserDocumentId: `d-${url}` });
  const send = (command: Record<string, unknown>, source: ActiveTab) =>
    runs.dispatch({ channel: ONE_CLICK_CHANNEL, documentId: DOC, ...command } as OneClickCommand, source);
  const start = async (url = 'https://console.aws.amazon.com/') => {
    const result = await send({ type: 'start', vaultId: 'v1', entryId: 'e1' }, at(url));
    if (result.status !== 'run') throw new Error(result.status);
    return result.run.runId;
  };
  return { fill: () => { filled = { vaultId: 'v1', entryId: 'e1' }; }, usage, opened, voted, refuseOpening: () => { openable = false; }, reported, runs, at, send, start, advance: (ms: number) => { now += ms; }, lock: () => { status = 'locked'; } };
}
const HOME = 'https://console.aws.amazon.com/';
const SIGNIN = 'https://eu-north-1.signin.aws.amazon.com/oauth';

describe('one-click run authority', () => {
  it('starts only for a matching credential while unlocked', async () => {
    const t = setup();
    expect((await t.send({ type: 'start', vaultId: 'v1', entryId: 'e1' }, t.at('https://evil.example/'))).status).toBe('idle');
    expect((await t.send({ type: 'start', vaultId: 'v1', entryId: 'other' }, t.at(HOME))).status).toBe('idle');
    expect((await t.send({ type: 'start', vaultId: 'v1', entryId: 'e1' }, t.at('http://console.aws.amazon.com/'))).status).toBe('idle');
    t.lock();
    expect((await t.send({ type: 'start', vaultId: 'v1', entryId: 'e1' }, t.at(HOME))).status).toBe('idle');
  });
  it('follows one same-site host change before any value and then pins the host', async () => {
    const t = setup(); const runId = await t.start();
    expect(await t.send({ type: 'step', runId, stage: 'entry' }, t.at(HOME))).toEqual({ status: 'granted' });
    expect(await t.send({ type: 'resume' }, t.at(SIGNIN))).toMatchObject({ status: 'run', run: { match: 'related' } });
    expect(await t.send({ type: 'step', runId, stage: 'login' }, t.at(SIGNIN))).toEqual({ status: 'granted' });
    expect(await t.send({ type: 'resume' }, t.at('https://other.aws.amazon.com/'))).toEqual({ status: 'idle' });
    expect(await t.send({ type: 'step', runId, stage: 'totp' }, t.at(SIGNIN))).toEqual({ status: 'stopped' });
  });
  it('refuses a second host change', async () => {
    const t = setup(); await t.start();
    expect((await t.send({ type: 'resume' }, t.at(SIGNIN))).status).toBe('run');
    expect((await t.send({ type: 'resume' }, t.at('https://us-east-1.signin.aws.amazon.com/'))).status).toBe('idle');
  });
  it('never crosses to another site, even before a value', async () => {
    const t = setup(); await t.start();
    expect((await t.send({ type: 'resume' }, t.at('https://aws.evil.example/'))).status).toBe('idle');
    expect((await t.send({ type: 'resume' }, t.at(HOME))).status).toBe('idle');
  });
  it('grants each stage once, so a rejected password is never resubmitted', async () => {
    const t = setup(); const runId = await t.start();
    expect((await t.send({ type: 'step', runId, stage: 'identifier' }, t.at(HOME))).status).toBe('granted');
    expect((await t.send({ type: 'step', runId, stage: 'password' }, t.at(HOME))).status).toBe('granted');
    expect((await t.send({ type: 'step', runId, stage: 'password' }, t.at(HOME))).status).toBe('stopped');
    expect((await t.send({ type: 'step', runId, stage: 'totp' }, t.at(HOME))).status).toBe('stopped');
  });
  it('a combined form after a rejected password never submits that password again', async () => {
    const t = setup(); const runId = await t.start();
    expect((await t.send({ type: 'step', runId, stage: 'password' }, t.at(HOME))).status).toBe('granted');
    expect((await t.send({ type: 'step', runId, stage: 'login' }, t.at(HOME))).status).toBe('stopped');
    const second = await t.start();
    expect((await t.send({ type: 'step', runId: second, stage: 'identifier' }, t.at(HOME))).status).toBe('granted');
    expect((await t.send({ type: 'step', runId: second, stage: 'login' }, t.at(HOME))).status).toBe('granted');
  });
  it('a combined login also consumes identifier and password', async () => {
    const t = setup(); const runId = await t.start();
    await t.send({ type: 'step', runId, stage: 'login' }, t.at(HOME));
    expect((await t.send({ type: 'step', runId, stage: 'password' }, t.at(HOME))).status).toBe('stopped');
  });
  it('is bound to its tab and ends on timeout, lock, stop and tab close', async () => {
    const other = setup(); await other.start();
    expect((await other.send({ type: 'resume' }, other.at(HOME, 2))).status).toBe('idle');
    const late = setup(); await late.start(); late.advance(60_000);
    expect((await late.send({ type: 'resume' }, late.at(HOME))).status).toBe('idle');
    const locked = setup(); await locked.start(); locked.lock();
    expect((await locked.send({ type: 'resume' }, locked.at(HOME))).status).toBe('idle');
    const stopped = setup(); const runId = await stopped.start();
    await stopped.send({ type: 'stop', runId }, stopped.at(HOME));
    expect((await stopped.send({ type: 'resume' }, stopped.at(HOME))).status).toBe('idle');
    const closed = setup(); await closed.start(); closed.runs.clearTab(1);
    expect((await closed.send({ type: 'resume' }, closed.at(HOME))).status).toBe('idle');
    const relocked = setup(); await relocked.start(); relocked.runs.clear();
    expect((await relocked.send({ type: 'resume' }, relocked.at(HOME))).status).toBe('idle');
  });
  it('ignores a foreign run id', async () => {
    const t = setup(); await t.start();
    expect((await t.send({ type: 'step', runId: 'forged', stage: 'login' }, t.at(HOME))).status).toBe('stopped');
  });
});

describe('hidden prompt and missing-prompt report', () => {
  it('keeps a dismissed prompt hidden in that tab until the host changes', async () => {
    const t = setup();
    await t.send({ type: 'dismiss' }, t.at(HOME));
    expect((await t.send({ type: 'resume' }, t.at(`${HOME}other`))).status).toBe('hidden');
    expect((await t.send({ type: 'resume' }, t.at(HOME, 2))).status).toBe('idle');
    expect((await t.send({ type: 'resume' }, t.at(SIGNIN))).status).toBe('idle');
    expect((await t.send({ type: 'resume' }, t.at(HOME))).status).toBe('idle');
  });
  it('reports only a host with a saved entry while unlocked and not dismissed', async () => {
    const t = setup();
    await t.send({ type: 'prompt-missing' }, t.at('https://unrelated.example/'));
    expect(t.reported).toEqual([]);
    await t.send({ type: 'prompt-missing' }, t.at(HOME));
    expect(t.reported).toEqual([HOME]);
    await t.send({ type: 'dismiss' }, t.at(HOME));
    await t.send({ type: 'prompt-missing' }, t.at(HOME));
    t.lock();
    await t.send({ type: 'prompt-missing' }, t.at(HOME, 2));
    expect(t.reported).toEqual([HOME]);
  });
});

describe('remembered login address', () => {
  const LOGIN = 'https://console.aws.amazon.com/login';
  const published = { 'console.aws.amazon.com': LOGIN };
  const navigate = (t: ReturnType<typeof setup>, runId: string, url = HOME) => t.send({ type: 'navigate', runId }, t.at(url));

  it('opens the address once per click and only as the first action', async () => {
    const t = setup([entry], published), runId = await t.start();
    expect(await navigate(t, runId)).toEqual({ status: 'granted' });
    expect(t.opened).toEqual([LOGIN]);
    expect(await navigate(t, runId)).toEqual({ status: 'idle' });
    expect(await t.send({ type: 'resume' }, t.at(LOGIN))).toMatchObject({ status: 'run', run: { opened: true } });
    expect(await navigate(t, runId, `${HOME}other`)).toEqual({ status: 'idle' });
    const later = setup([entry], published), second = await later.start();
    await later.send({ type: 'step', runId: second, stage: 'entry' }, later.at(HOME));
    expect(await navigate(later, second)).toEqual({ status: 'idle' });
    expect([...t.opened, ...later.opened]).toEqual([LOGIN]);
  });
  it('opens nothing without a run, with a foreign run id, or when two requests race', async () => {
    const t = setup([entry], published);
    expect(await navigate(t, 'forged')).toEqual({ status: 'stopped' });
    await t.start();
    expect(await navigate(t, 'forged')).toEqual({ status: 'stopped' });
    expect(t.opened).toEqual([]);
    const runId = await t.start();
    await Promise.all([navigate(t, runId), navigate(t, runId)]);
    expect(t.opened).toEqual([LOGIN]);
  });
  it('ignores a published address on a sibling host, also when the page links to it', async () => {
    const evil = 'https://evil.aws.amazon.com/login', t = setup([entry], { 'console.aws.amazon.com': evil });
    expect(await t.send({ type: 'resume' }, t.at(HOME))).toEqual({ status: 'idle' });
    expect(await t.send({ type: 'links', links: [evil] }, t.at(HOME))).toEqual({ status: 'idle' });
    const runId = await t.start();
    expect(await navigate(t, runId)).toEqual({ status: 'idle' });
    expect(t.opened).toEqual([]);
  });
  it('does not name the address to the page', async () => {
    const t = setup([entry], published), runId = await t.start();
    const answers = [await navigate(t, runId), await t.send({ type: 'resume' }, t.at(LOGIN)), await t.send({ type: 'links', links: [HOME] }, t.at(HOME))];
    expect(JSON.stringify(answers)).not.toContain('/login');
  });
  it('tells a page only that an address is known, and which of its own links it is', async () => {
    const t = setup([entry], published);
    expect(await t.send({ type: 'resume' }, t.at(HOME))).toEqual({ status: 'idle', addressKnown: true });
    expect(await t.send({ type: 'resume' }, t.at('https://unrelated.example/'))).toEqual({ status: 'idle' });
    expect(await t.send({ type: 'links', links: [HOME, LOGIN] }, t.at(HOME))).toEqual({ status: 'link', link: LOGIN });
    expect(await t.send({ type: 'links', links: [LOGIN] }, t.at('https://unrelated.example/'))).toEqual({ status: 'idle' });
    t.lock();
    expect(await t.send({ type: 'resume' }, t.at(HOME))).toEqual({ status: 'idle' });
    expect(await t.send({ type: 'links', links: [LOGIN] }, t.at(HOME))).toEqual({ status: 'idle' });
  });
  it('marks a missed address as failed once and still allows clicking', async () => {
    const t = setup([entry], published), runId = await t.start();
    const missed = (reason: string, url: string) => t.send({ type: 'address-missed', runId, reason }, t.at(url));
    expect(await missed('not-found', HOME)).toEqual({ status: 'idle' });
    await navigate(t, runId);
    expect(await missed('not-found', LOGIN)).toEqual({ status: 'granted' });
    expect(await missed('not-found', LOGIN)).toEqual({ status: 'idle' });
    expect(t.voted).toEqual([`failed ${LOGIN}`]);
    expect(await t.send({ type: 'step', runId, stage: 'entry' }, t.at(LOGIN))).toEqual({ status: 'granted' });
    expect(await navigate(t, await t.start())).toEqual({ status: 'idle' });
  });
  it('does not blame the address when it redirected to a page without any evidence', async () => {
    const t = setup([entry], published), runId = await t.start();
    await navigate(t, runId);
    await t.send({ type: 'address-missed', runId, reason: 'no-form' }, t.at(HOME));
    expect(t.voted).toEqual([]);
    expect(await navigate(t, await t.start())).toEqual({ status: 'granted' });
  });
  it('falls back when the tab already shows another document', async () => {
    const t = setup([entry], published); t.refuseOpening();
    const runId = await t.start();
    expect(await navigate(t, runId)).toEqual({ status: 'idle' });
    expect(await t.send({ type: 'resume' }, t.at(HOME))).toMatchObject({ status: 'run', run: { opened: false } });
  });
  it('learns from a run that ended on a signed-in page', async () => {
    const t = setup(), runId = await t.start();
    await t.send({ type: 'step', runId, stage: 'entry' }, t.at(HOME));
    await t.send({ type: 'resume' }, t.at(SIGNIN));
    await t.send({ type: 'step', runId, stage: 'login' }, t.at(SIGNIN));
    expect(await t.send({ type: 'form', stage: 'login' }, t.at(SIGNIN))).toEqual({ status: 'granted' });
    expect(await t.send({ type: 'resume' }, t.at(SIGNIN))).toMatchObject({ awaitsSignIn: true });
    expect(t.usage.loginAddress('console.aws.amazon.com')).toBeNull();
    await t.send({ type: 'signed-in' }, t.at(HOME));
    expect(t.usage.loginAddress('console.aws.amazon.com')?.loginUrl).toBe(SIGNIN);
    expect(t.voted).toEqual([`worked ${SIGNIN}`]);
  });
});

describe('sign-in without a run', () => {
  it('learns for the Entry filled in this tab, and nothing when the account is unknown', async () => {
    for (const fill of [true, false]) {
      const t = setup();
      if (fill) t.fill();
      await t.send({ type: 'form', stage: 'login' }, t.at(SIGNIN));
      await t.send({ type: 'signed-in' }, t.at(HOME));
      expect(t.usage.loginAddress('console.aws.amazon.com')?.loginUrl).toBe(fill ? SIGNIN : undefined);
    }
  });
});

describe('settled page', () => {
  it('counts as a sign-in for this tab without a sign-out control', async () => {
    const t = setup(); t.fill();
    await t.send({ type: 'form', stage: 'login' }, t.at(SIGNIN));
    await t.send({ type: 'settled', links: [HOME] }, t.at(HOME, 2));
    expect(t.usage.loginAddress('console.aws.amazon.com')).toBeNull();
    await t.send({ type: 'settled', links: [HOME] }, t.at(HOME));
    expect(t.usage.loginAddress('console.aws.amazon.com')?.loginUrl).toBe(SIGNIN);
  });
});

describe('one-click message guard', () => {
  const base = { channel: ONE_CLICK_CHANNEL, documentId: DOC };
  it('accepts only the exact vocabulary', () => {
    expect(isOneClickCommand({ ...base, type: 'resume' })).toBe(true);
    expect(isOneClickCommand({ ...base, type: 'session-notice' })).toBe(true);
    expect(isOneClickCommand({ ...base, type: 'session-notice', at: 0 })).toBe(false);
    for (const bad of [null, {}, { ...base, type: 'resume', url: 'https://x' }, { ...base, type: 'step', runId: 'r', stage: 'register' },
      { ...base, type: 'signed-in', url: 'https://x' }, { ...base, type: 'form', stage: 'totp' }, { ...base, type: 'form', stage: 'login', url: 'https://x' },
      { ...base, type: 'links', links: ['https://x.com/login?next=1'] }, { ...base, type: 'links', links: Array(201).fill('https://x.com/') },
      { ...base, type: 'navigate', runId: 'r', linkedHosts: [] }, { ...base, type: 'settled' }, { ...base, type: 'settled', links: ['https://x.com/login?next=1'] }, { ...base, type: 'navigate', runId: 'r', url: 'https://x.com/' },
      { ...base, type: 'address-missed', runId: 'r', reason: 'offline' },
      { ...base, type: 'start', vaultId: '', entryId: 'e' }, { ...base, documentId: 'short', type: 'resume' }, { ...base, channel: 'x', type: 'resume' }])
      expect(isOneClickCommand(bad)).toBe(false);
  });
});

describe('passive session notice', () => {
  const notice = (t: ReturnType<typeof setup>, tab = 1) => t.send({ type: 'session-notice' }, t.at(HOME, tab));
  it('grants one notice across tabs per interval while locked', async () => {
    const t = setup(); t.lock();
    expect(await notice(t)).toEqual({ status: 'granted' });
    expect(await notice(t, 2)).toEqual({ status: 'hidden' });
    t.advance(SESSION_NOTICE_INTERVAL_MS - 1);
    expect(await notice(t)).toEqual({ status: 'hidden' });
    t.advance(1);
    expect(await notice(t, 3)).toEqual({ status: 'granted' });
  });
  it('grants a single notice to concurrent tabs', async () => {
    const t = setup(); t.lock();
    const results = await Promise.all([1, 2, 3].map(tab => notice(t, tab)));
    expect(results.filter(result => result.status === 'granted')).toHaveLength(1);
  });
  it('does not spend the notice while unlocked', async () => {
    const t = setup();
    expect(await notice(t)).toEqual({ status: 'hidden' });
    t.lock();
    expect(await notice(t)).toEqual({ status: 'granted' });
  });
});
