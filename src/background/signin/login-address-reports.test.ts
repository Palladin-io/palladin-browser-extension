import { describe, expect, it, vi } from 'vitest';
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
  const create = () => { const reports = new LoginAddressReports(storage, () => clock.now, () => random); reports.open(session()); return reports; };
  const send = vi.fn(async (): Promise<ReportAnswer> => 'accepted');
  return { data, clock, create, send, always: () => true };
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
  it('survives a restart sealed and reports an address only once', async () => {
    const t = setup();
    await t.create().schedule(report());
    expect(t.data[LOGIN_ADDRESS_REPORTS_KEY]).toEqual([{ profileId: 'api:user', payload: expect.stringMatching(/^sealed:/) }]);
    expect(JSON.stringify(t.data)).not.toContain('example.com');
    t.clock.now = HOUR;
    await t.create().sendDue(t.always, t.send);
    const later = t.create();
    await later.schedule(report()); await later.schedule({ ...report(), outcome: 'failed' });
    t.clock.now = 100 * HOUR;
    await later.sendDue(t.always, t.send);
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
  it('drops cancelled and unneeded reports', async () => {
    const t = setup(), reports = t.create();
    await reports.schedule(report()); await reports.cancel(report());
    await reports.schedule(report('b.example.org'));
    t.clock.now = HOUR;
    await reports.sendDue(() => false, t.send); await reports.sendDue(t.always, t.send);
    expect(t.send).not.toHaveBeenCalled();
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
