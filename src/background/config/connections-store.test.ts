import { describe, expect, it } from 'vitest';
import { ServerConfigStore, CONNECTIONS_CONFIG_KEY, SERVER_CONFIG_KEY } from './server-config-store';
import type { Connection } from '../../shared/config/connection';

const connection: Connection = { name: 'Own server', apiUrl: 'https://api.example.test', webUrl: 'https://panel.example.test/app', sharedUnlockEnabled: true, allowHttp: false };
function fixture() {
  const data: Record<string, unknown> = {};
  const store = new ServerConfigStore({ get: async () => data, set: async values => { Object.assign(data, values); }, remove: async () => {} }, 'https://default.example.test');
  return { store, data };
}
const PACKAGED_API = 'https://api.packaged.example.test';
const PACKAGED_PANEL = 'https://panel.packaged.example.test';
function packagedFixture(data: Record<string, unknown> = {}, apiUrl = PACKAGED_API, webUrl = PACKAGED_PANEL) {
  const storage = { get: async () => data, set: async (values: Record<string, unknown>) => { Object.assign(data, values); }, remove: async () => {} };
  return { data, open: async () => { const store = new ServerConfigStore(storage, apiUrl, webUrl); await store.initialize(); return store; } };
}
describe('server of Secret Key records kept without an origin', () => {
  it('is the packaged one, also after a restart with another server added', async () => {
    const f = packagedFixture();
    const store = await f.open();
    await store.saveConnection(store.activeConnection!);
    expect((await f.open()).unboundSecretOrigin).toBe(PACKAGED_API);

    await store.saveConnection(connection);
    expect((await f.open()).unboundSecretOrigin).toBe(PACKAGED_API);
  });
  it('is uncertain once another server was or may have been configured', async () => {
    for (const data of [{ [SERVER_CONFIG_KEY]: PACKAGED_API }, { [CONNECTIONS_CONFIG_KEY]: 'unreadable' },
      { [CONNECTIONS_CONFIG_KEY]: { connections: [connection], activeApiUrl: connection.apiUrl } }]) {
      expect((await packagedFixture(data).open()).unboundSecretOrigin).toBeNull();
    }
  });
  it('stays uncertain after the unreadable settings are replaced', async () => {
    for (const unreadable of [{ [CONNECTIONS_CONFIG_KEY]: 'unreadable' }, { [SERVER_CONFIG_KEY]: 'not a URL' }]) {
      const data: Record<string, unknown> = { ...unreadable };
      const open = async () => {
        const store = new ServerConfigStore({ get: async key => ({ [String(key)]: data[String(key)] }),
          set: async values => { Object.assign(data, values); }, remove: async key => { delete data[String(key)]; } }, PACKAGED_API);
        await store.initialize();
        return store;
      };
      await open();
      expect((await open()).unboundSecretOrigin).toBeNull();
      await (await open()).saveConnection({ ...connection, apiUrl: PACKAGED_API });
      expect((await open()).unboundSecretOrigin).toBeNull();
    }
  });
});
describe('packaged connection', () => {
  const environment = { apiUrl: PACKAGED_API, webOrigin: PACKAGED_PANEL };
  it('admits the packaged panel when the user has saved nothing', async () => {
    const f = packagedFixture();
    const store = await f.open();
    expect(store.sharedUnlockEnvironments).toEqual([environment]);
    expect(store.connections).toEqual({ connections: [store.activeConnection], activeApiUrl: PACKAGED_API });
    expect(f.data).toEqual({});
  });
  it('admits it when only the packaged API was saved by the older form', async () => {
    for (const data of [{ [SERVER_CONFIG_KEY]: PACKAGED_API },
      { [SERVER_CONFIG_KEY]: PACKAGED_API, [CONNECTIONS_CONFIG_KEY]: { connections: [], activeApiUrl: null } }]) {
      expect((await packagedFixture(data).open()).sharedUnlockEnvironments).toEqual([environment]);
    }
  });
  it('never applies to another API address', async () => {
    const store = await packagedFixture({ [SERVER_CONFIG_KEY]: 'https://api.example.test' }).open();
    expect(store.sharedUnlockEnvironments).toEqual([]);
    expect(store.activeConnection).toBeUndefined();
  });
  it('keeps an explicit OFF and an explicitly chosen panel after a restart', async () => {
    const f = packagedFixture();
    const packaged = (await f.open()).activeConnection!;
    await (await f.open()).saveConnection({ ...packaged, sharedUnlockEnabled: false });
    expect((await f.open()).sharedUnlockEnvironments).toEqual([]);
    await (await f.open()).saveConnection({ ...packaged, webUrl: 'https://own-panel.example.test' });
    expect((await f.open()).sharedUnlockEnvironments).toEqual([{ apiUrl: PACKAGED_API, webOrigin: 'https://own-panel.example.test' }]);
  });
  it('does not return while another connection is saved but inactive', async () => {
    const f = packagedFixture();
    const store = await f.open();
    await store.saveConnection(connection);
    await store.save(PACKAGED_API);
    expect(store.sharedUnlockEnvironments).toEqual([]);
    expect((await f.open()).sharedUnlockEnvironments).toEqual([]);
  });
  it('fails closed on corrupted metadata, which may have held an explicit OFF', async () => {
    const store = await packagedFixture({ [CONNECTIONS_CONFIG_KEY]: { connections: [connection, connection], activeApiUrl: connection.apiUrl } }).open();
    expect(store.sharedUnlockEnvironments).toEqual([]);
  });
  it('is not authorized before stored settings are loaded', () => {
    const store = new ServerConfigStore({ get: async () => ({}), set: async () => {}, remove: async () => {} }, PACKAGED_API, PACKAGED_PANEL);
    expect(store.sharedUnlockEnvironments).toEqual([]);
  });
  it('does not stand in for HTTP consent', async () => {
    for (const [api, web] of [['http://localhost:5000', PACKAGED_PANEL], [PACKAGED_API, 'http://localhost:5173']] as const) {
      const store = await packagedFixture({}, api, web).open();
      expect(store.sharedUnlockEnvironments).toEqual([]);
      if (api.startsWith('http:')) expect(() => store.networkApiUrl).toThrow('HTTP requires consent');
    }
  });
});
describe('trusted connection configuration', () => {
  it('does not infer a trusted panel from a saved API', async () => {
    const f = fixture(); await f.store.initialize();
    expect(f.store.sharedUnlockEnvironments).toEqual([]);
  });
  it('does not grandfather HTTP access from a legacy API-only setting', async () => {
    const store = new ServerConfigStore({ get: async () => ({}), set: async () => {}, remove: async () => {} }, 'http://localhost:5000');
    expect(store.apiUrl).toBe('http://localhost:5000');
    expect(() => store.networkApiUrl).toThrow('HTTP requires consent');
    await store.saveConnection({ ...connection, apiUrl: 'http://localhost:5000', allowHttp: true });
    expect(store.networkApiUrl).toBe('http://localhost:5000');
  });
  it('keeps multiple public configurations but admits only the active pair', async () => {
    const f = fixture(); await f.store.saveConnection(connection);
    const second = { ...connection, apiUrl: 'https://other.example.test', webUrl: 'https://other-panel.example.test' };
    await f.store.saveConnection(second);
    expect(f.store.connections.connections).toHaveLength(2);
    expect(f.store.sharedUnlockEnvironments).toEqual([{ apiUrl: second.apiUrl, webOrigin: second.webUrl }]);
    await f.store.activateConnection(connection.apiUrl);
    expect(f.store.apiUrl).toBe(connection.apiUrl);
    expect(f.store.sharedUnlockEnvironments).toEqual([{ apiUrl: connection.apiUrl, webOrigin: 'https://panel.example.test' }]);
  });
  it('requires explicit HTTP consent, including localhost and LAN', async () => {
    const f = fixture();
    for (const host of ['localhost:5000', '127.0.0.1:5000', '[::1]:5000', '192.168.1.5:5000']) {
      const http = { ...connection, apiUrl: `http://${host}` };
      await expect(f.store.saveConnection(http)).rejects.toThrow();
      await f.store.saveConnection({ ...http, allowHttp: true });
      expect(f.store.apiUrl).toBe(http.apiUrl);
    }
  });
  it('OFF removes admission without deleting the configuration', async () => {
    const f = fixture(); await f.store.saveConnection(connection);
    await f.store.saveConnection({ ...connection, sharedUnlockEnabled: false });
    expect(f.store.sharedUnlockEnvironments).toEqual([]);
    expect(f.store.connections.connections).toHaveLength(1);
  });
  it('fails closed on corrupted or duplicate durable connection metadata', async () => {
    const f = fixture();
    f.data[CONNECTIONS_CONFIG_KEY] = { connections: [connection, connection], activeApiUrl: connection.apiUrl };
    await f.store.initialize();
    expect(f.store.sharedUnlockEnvironments).toEqual([]);
  });
});
