import { describe, expect, it, vi } from 'vitest';
import { LOGIN_CATALOG_KEY, LoginAddressCatalog, type CatalogDownload } from './login-address-catalog';

const DAY = 24 * 60 * 60_000, SITE = 'www.example.com', LOGIN = 'https://www.example.com/login';
function setup() {
  const data: Record<string, unknown> = {}, state = { now: DAY, apiUrl: 'https://api.example.test' };
  const storage = { get: async () => structuredClone(data), set: async (values: Record<string, unknown>) => { Object.assign(data, structuredClone(values)); } };
  const download = vi.fn(async (_etag: string | null): Promise<CatalogDownload | null> => ({ etag: '"1"', items: [{ siteHost: SITE, loginUrl: LOGIN }] }));
  const create = () => new LoginAddressCatalog(storage, () => state.apiUrl, download, () => state.now);
  return { data, state, download, create };
}

describe('shared login address catalog', () => {
  it('downloads at most daily, also across restarts, and then revalidates with the ETag', async () => {
    const t = setup(), catalog = t.create();
    expect(catalog.available).toBe(false);
    await catalog.refresh(); await catalog.refresh();
    expect(catalog.get(SITE)).toBe(LOGIN);
    const restarted = t.create();
    t.state.now += DAY - 1; await restarted.refresh();
    expect(t.download).toHaveBeenCalledExactlyOnceWith(null);
    expect(restarted.get(SITE)).toBe(LOGIN);
    t.state.now += 1; t.download.mockResolvedValueOnce(null);
    await restarted.refresh(); await restarted.refresh();
    expect(t.download).toHaveBeenCalledTimes(2);
    expect(t.download).toHaveBeenLastCalledWith('"1"');
    expect(restarted.get(SITE)).toBe(LOGIN);
  });
  it('skips every item that is not a valid address of its own site', async () => {
    const t = setup(), catalog = t.create();
    t.download.mockResolvedValueOnce({ etag: null, items: [null, 'x', { siteHost: SITE }, { siteHost: SITE, loginUrl: 'http://www.example.com/login' },
      { siteHost: SITE, loginUrl: 'https://evil.example.net/login' }, { siteHost: SITE, loginUrl: `${LOGIN}?a=1` }, { siteHost: '10.0.0.1', loginUrl: 'https://10.0.0.1/login' },
      { siteHost: SITE, loginUrl: 'https://www.example.com/logout' }, { siteHost: 'ok.example.com', loginUrl: 'https://ok.example.com/login', extra: 1 }] });
    await catalog.refresh();
    expect(catalog.get(SITE)).toBeNull();
    expect(catalog.get('10.0.0.1')).toBeNull();
    expect(catalog.get('ok.example.com')).toBe('https://ok.example.com/login');
    expect((t.data[LOGIN_CATALOG_KEY] as { items: unknown[] }).items).toHaveLength(1);
  });
  it('keeps the last valid copy after a failure and retries no sooner than in an hour', async () => {
    const t = setup(), catalog = t.create();
    await catalog.refresh();
    t.state.now += DAY; t.download.mockRejectedValueOnce(new Error('offline'));
    await expect(catalog.refresh()).rejects.toThrow();
    await catalog.refresh();
    expect(t.download).toHaveBeenCalledTimes(2);
    expect(catalog.get(SITE)).toBe(LOGIN);
    t.state.now += 60 * 60_000; await catalog.refresh();
    expect(t.download).toHaveBeenCalledTimes(3);
  });
  it('never uses the catalog of another server', async () => {
    const t = setup(), catalog = t.create();
    await catalog.refresh();
    t.state.apiUrl = 'https://other.example.test';
    expect(catalog.available).toBe(false);
    expect(catalog.get(SITE)).toBeNull();
    await catalog.refresh();
    expect(t.download).toHaveBeenLastCalledWith(null);
  });
});
