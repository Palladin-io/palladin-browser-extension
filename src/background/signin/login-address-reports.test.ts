import { describe, expect, it, vi } from 'vitest';
import { ONE_CLICK_DISABLED_KEY, ONE_CLICK_MUTED_KEY } from '@shared/config/one-click-preferences';
import { CAPTURE_PREFERENCES_KEY, CapturePreferenceStore } from '../capture/preferences';
import { LOGIN_ADDRESS_REPORTS_KEY, LoginAddressReports, type LoginAddressReport, type ReportAnswer } from './login-address-reports';

const HOUR = 60 * 60_000;
const report = (site = 'www.example.com'): LoginAddressReport => ({ siteHost: site, loginUrl: `https://${site}/login`, outcome: 'worked' });
const session = (profileId = 'api:user') => ({ profileId,
  seal: (plaintext: Uint8Array) => `sealed:${btoa(new TextDecoder().decode(plaintext))}`,
  open: (payload: string) => new TextEncoder().encode(atob(payload.slice(7))) });

function setup(random = 0) {
  const data: Record<string, unknown> = {};
  const clock = { now: 0 };
  const storage = { get: async () => structuredClone(data), set: async (values: Record<string, unknown>) => { Object.assign(data, structuredClone(values)); } };
  const capture = new CapturePreferenceStore(storage);
  const create = () => { const reports = new LoginAddressReports(storage, () => clock.now, () => random, capture); reports.open(session()); return reports; };
  const send = vi.fn(async (): Promise<ReportAnswer> => 'accepted');
  return { data, clock, storage, capture, create, send, always: () => true };
}

describe('login address reports', () => {
  it.each([[0, HOUR], [0.999999, 24 * HOUR]])('waits between 1 and 24 hours (random %f)', async (random, delay) => {
    const t = setup(random), reports = t.create();
    await reports.schedule(report());
    t.clock.now = delay - 100_000;
    await reports.sendDue(t.always, t.send);
    expect(t.send).not.toHaveBeenCalled();
    t.clock.now = delay;
    await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledExactlyOnceWith(report());
  });
  it('survives a restart sealed and repeats an outcome only after 7 days', async () => {
    const t = setup();
    await t.create().schedule(report());
    expect(t.data[LOGIN_ADDRESS_REPORTS_KEY]).toEqual([{ profileId: 'api:user', payload: expect.stringMatching(/^sealed:/) }]);
    expect(JSON.stringify(t.data)).not.toContain('example.com');
    t.clock.now = HOUR;
    await t.create().sendDue(t.always, t.send);
    const later = t.create();
    await later.schedule(report());
    t.clock.now = 100 * HOUR;
    await later.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledTimes(1);
    t.clock.now = HOUR + 7 * 24 * HOUR;
    await later.schedule(report());
    t.clock.now += HOUR;
    await later.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledTimes(2);
  });
  it('corrects an earlier vote in both directions, also when the catalog does not need it, without flapping', async () => {
    const t = setup(), reports = t.create(), failed = { ...report(), outcome: 'failed' as const };
    const next = async (item: LoginAddressReport, needed: boolean, wait = HOUR) => {
      await reports.schedule(item); t.clock.now += wait; await reports.sendDue(() => needed, t.send);
    };
    await next(report(), true);
    await next(failed, false);
    expect(t.send.mock.calls).toEqual([[report()], [failed]]);
    await next(report(), false, 24 * HOUR);
    expect(t.send).toHaveBeenCalledTimes(2);
    t.clock.now = HOUR + 7 * 24 * HOUR + HOUR;
    await reports.sendDue(() => false, t.send);
    expect(t.send).toHaveBeenLastCalledWith(report());
    expect(t.send).toHaveBeenCalledTimes(3);
  });
  it('keeps one waiting vote per site: the newest', async () => {
    const t = setup(), reports = t.create(), moved = { ...report(), loginUrl: 'https://www.example.com/new' };
    await reports.schedule({ ...report(), outcome: 'failed' }); await reports.schedule(report()); await reports.schedule(moved);
    t.clock.now = HOUR;
    await reports.sendDue(t.always, t.send); await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledExactlyOnceWith(moved);
  });
  it('drops a waiting correction when the sent vote became true again', async () => {
    const t = setup(), reports = t.create();
    await reports.schedule(report()); t.clock.now = HOUR; await reports.sendDue(t.always, t.send);
    await reports.schedule({ ...report(), outcome: 'failed' }); await reports.schedule(report());
    t.clock.now = 100 * HOUR; await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledTimes(1);
  });
  it('sends one report at a time', async () => {
    const t = setup(), reports = t.create();
    await reports.schedule(report()); await reports.schedule(report('b.example.org'));
    t.clock.now = HOUR;
    await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledTimes(1);
    await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenLastCalledWith(report('b.example.org'));
  });
  it('waits again after a refusal over the limit or a network error, and gives up on an invalid address', async () => {
    const t = setup(), reports = t.create();
    await reports.schedule(report());
    t.clock.now = HOUR;
    t.send.mockResolvedValueOnce('later');
    await reports.sendDue(t.always, t.send); await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledTimes(1);
    t.clock.now = 2 * HOUR;
    t.send.mockRejectedValueOnce(new Error('offline'));
    await reports.sendDue(t.always, t.send);
    t.clock.now = 3 * HOUR;
    t.send.mockResolvedValueOnce('rejected');
    await reports.sendDue(t.always, t.send);
    t.clock.now = 10 * HOUR;
    await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledTimes(3);
  });
  it.each(['worked', 'failed'] as const)('refuses a %s vote for an address on another host and keeps the waiting one', async outcome => {
    const t = setup(), reports = t.create();
    await reports.schedule(report());
    await reports.schedule({ siteHost: 'www.example.com', loginUrl: 'https://accounts.example.com/login', outcome });
    t.clock.now = HOUR;
    await reports.sendDue(t.always, t.send); await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledExactlyOnceWith(report());
  });
  it('removes votes for another host that an earlier version left in the sealed queue', async () => {
    const t = setup(), other = { ...report(), loginUrl: 'https://accounts.example.com/login' };
    const waiting = [{ ...other, dueAt: 0 }, { ...report('b.example.org'), dueAt: 0 }];
    // An earlier opposite vote must not let one out as a correction.
    const reported = [{ ...other, outcome: 'failed', sentAt: 0 }];
    t.data[LOGIN_ADDRESS_REPORTS_KEY] = [{ profileId: 'api:user',
      payload: session().seal(new TextEncoder().encode(JSON.stringify({ document: 'login-address-reports/v1', waiting, reported }))) }];
    const reports = t.create();
    await vi.waitFor(() => {
      const [{ payload }] = t.data[LOGIN_ADDRESS_REPORTS_KEY] as [{ payload: string }];
      expect(JSON.parse(new TextDecoder().decode(session().open(payload))).waiting).toEqual([waiting[1]]);
    });
    t.clock.now = HOUR;
    await reports.sendDue(t.always, t.send); await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledExactlyOnceWith(report('b.example.org'));
  });
  it('drops unneeded reports', async () => {
    const t = setup(), reports = t.create();
    await reports.schedule(report('b.example.org'));
    t.clock.now = HOUR;
    await reports.sendDue(() => false, t.send); await reports.sendDue(t.always, t.send);
    expect(t.send).not.toHaveBeenCalled();
  });
  it('discards every waiting report when the toast was turned off meanwhile', async () => {
    const t = setup(), reports = t.create();
    await reports.schedule(report());
    t.clock.now = HOUR / 2;
    await reports.schedule(report('b.example.org'));
    t.data[ONE_CLICK_DISABLED_KEY] = true;
    t.clock.now = HOUR;
    await reports.sendDue(t.always, t.send);
    delete t.data[ONE_CLICK_DISABLED_KEY];
    t.clock.now = 100 * HOUR;
    await reports.sendDue(t.always, t.send); await reports.sendDue(t.always, t.send);
    expect(t.send).not.toHaveBeenCalled();
  });
  it('discards the report of a site muted meanwhile and still sends the others', async () => {
    const t = setup(), reports = t.create();
    await reports.schedule(report()); await reports.schedule(report('example.com'));
    t.data[ONE_CLICK_MUTED_KEY] = ['www.example.com'];
    t.clock.now = HOUR;
    await reports.sendDue(t.always, t.send);
    delete t.data[ONE_CLICK_MUTED_KEY];
    t.clock.now = 100 * HOUR;
    await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledExactlyOnceWith(report('example.com'));
  });
  it('discards a correction for a muted site', async () => {
    const t = setup(), reports = t.create();
    await reports.schedule(report()); t.clock.now = HOUR; await reports.sendDue(t.always, t.send);
    await reports.schedule({ ...report(), outcome: 'failed' });
    t.data[ONE_CLICK_MUTED_KEY] = ['www.example.com'];
    t.clock.now = 100 * HOUR;
    await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledExactlyOnceWith(report());
  });
  it('discards reports and corrections of a site this account muted for saving and still sends the others', async () => {
    const t = setup(), reports = t.create(), other = report('b.example.org');
    await reports.schedule(report()); t.clock.now = HOUR; await reports.sendDue(t.always, t.send);
    await reports.schedule({ ...report(), outcome: 'failed' });
    await reports.schedule(report('shop.example.com')); await reports.schedule(other);
    await t.capture.mute('api:user', 'example.com');
    await t.capture.mute('api:other', 'example.org');
    t.clock.now = 100 * HOUR;
    await reports.sendDue(t.always, t.send);
    await t.capture.unmute('api:user', 'example.com');
    t.clock.now = 200 * HOUR;
    await reports.sendDue(t.always, t.send); await reports.sendDue(t.always, t.send);
    expect(t.send.mock.calls).toEqual([[report()], [other]]);
  });
  it.each([ONE_CLICK_MUTED_KEY, CAPTURE_PREFERENCES_KEY])('sends nothing and keeps the report while %s cannot be read', async key => {
    const t = setup(), reports = t.create();
    await reports.schedule(report());
    t.clock.now = HOUR;
    const get = vi.spyOn(t.storage, 'get').mockImplementation(async (...[keys]: unknown[]) => {
      if ((keys as string[]).includes(key)) throw new Error('storage');
      return structuredClone(t.data);
    });
    await reports.sendDue(t.always, t.send);
    get.mockRestore();
    expect(t.send).not.toHaveBeenCalled();
    await reports.sendDue(t.always, t.send);
    expect(t.send).toHaveBeenCalledExactlyOnceWith(report());
  });
  it('sends nothing after a lock and keeps accounts apart', async () => {
    const t = setup(), reports = t.create();
    await reports.schedule(report());
    t.clock.now = HOUR;
    reports.close();
    await reports.sendDue(t.always, t.send);
    reports.open(session('api:other'));
    await reports.sendDue(t.always, t.send);
    expect(t.send).not.toHaveBeenCalled();
    await reports.forget('api:user');
    expect(t.data[LOGIN_ADDRESS_REPORTS_KEY]).toEqual([]);
  });
});
