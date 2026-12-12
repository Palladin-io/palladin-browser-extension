import { describe, expect, it, vi } from 'vitest';
import { TotpCaptureCoordinator, totpPageMatches } from './totp-coordinator';
import { parseCapturedTotp } from '@shared/totp-capture';
const uri = 'otpauth://totp/Example:alice?secret=JBSWY3DPEHPK3PXP&issuer=Example';
const source = { tabId: 1, frameId: 0, browserDocumentId: 'browser', topDocumentId: 'browser', documentId: 'document', url: 'https://example.com/setup' };
const target = { action: 'update' as const, vaultId: 'vault', entryId: 'entry', revision: '4', label: 'Alice', vaultLabel: 'Personal', hasTotp: true };
function fixture() {
  let generation = 1, live = true, time = 0;
  const save = vi.fn(async () => ({ action: 'updated' as const, revision: '5' }));
  const coordinator = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation, unlocked: true }),
    current: async () => live, sourceMatches: async () => true, activeTabId: async () => 1, choices: async () => [target], save,
    now: () => time, createId: () => crypto.randomUUID() });
  return { coordinator, save, expire: () => { time = 180_000; }, lock: () => { generation++; }, navigate: () => { live = false; } };
}
describe('TOTP candidate authority', () => {
  it('returns safe review and requires explicit replacement confirmation', async () => {
    const f = fixture(); expect(await f.coordinator.observe(uri, source)).toMatchObject({ status: 'accepted' });
    const review = await f.coordinator.review();
    expect(JSON.stringify(review)).not.toContain('JBSWY3DPEHPK3PXP');
    if (review.status !== 'ready') throw Error('missing review');
    expect(review.defaultTargetId).toBe(review.targets[0]!.id);
    expect(review.targets[0]).toMatchObject({ vaultId: 'vault', entryId: 'entry' });
    expect(await f.coordinator.save(review.id, review.targets[0]!.id, false)).toEqual({ status: 'confirmation-required' });
    expect(f.save).not.toHaveBeenCalled();
    expect(await f.coordinator.save(review.id, review.targets[0]!.id, true)).toEqual({ status: 'saved' });
  });
  it.each(['expire', 'lock', 'navigate'] as const)('rejects stale candidates after %s', async change => {
    const f = fixture(); await f.coordinator.observe(uri, source); const review = await f.coordinator.review();
    if (review.status !== 'ready') throw Error('missing review'); f[change]();
    expect(await f.coordinator.save(review.id, review.targets[0]!.id, true)).toEqual({ status: 'stale' });
    expect(f.save).not.toHaveBeenCalled();
  });
  it('requires a choice among multiple exact-host Credentials and exposes creation for an empty match', async () => {
    const session = async () => ({ profileId: 'user', generation: 1, unlocked: true });
    const create = { action: 'create' as const, vaultId: 'vault', label: 'Personal', vaultLabel: 'Personal' };
    for (const targets of [[create, target, { ...target, entryId: 'other' }], [create]]) {
      const c = new TotpCaptureCoordinator({ session, current: async () => true, sourceMatches: async () => true, activeTabId: async () => 1,
        choices: async () => targets, save: async () => ({action:'updated' as const,revision:'5'}) });
      await c.observe(uri, source); const review = await c.review();
      expect(review.status).toBe('ready'); if (review.status !== 'ready') throw Error('missing review');
      expect(review.defaultTargetId).toBeNull();
      expect(review.targets.filter(item => item.action === 'update')).toHaveLength(targets.length - 1);
      c.clear();
    }
  });
  it('does not expose the seed even when an untrusted issuer embeds it', async () => {
    const f = fixture(); await f.coordinator.observe(uri.replace('issuer=Example', 'issuer=JBSWY3DPEHPK3PXP'), source);
    expect(JSON.stringify(await f.coordinator.review())).not.toContain('JBSWY3DPEHPK3PXP');
  });
  it('invalidates a reviewed candidate when the page rotates its setup', async () => {
    const f = fixture(); await f.coordinator.observe(uri, source); const review = await f.coordinator.review();
    if (review.status !== 'ready') throw Error('missing review');
    await f.coordinator.observe(uri.replace('JBSWY3DPEHPK3PXP', 'KRSXG5DSNFXGOIDB'), source);
    expect(await f.coordinator.save(review.id, review.targets[0]!.id, true)).toEqual({ status: 'stale' });
    expect(f.save).not.toHaveBeenCalled();
  });
  it('discards an observation whose initiating session changed while awaiting source validation', async () => {
    let release!: (live: boolean) => void; let generation = 1;
    const coordinator = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation, unlocked: true }),
      current: () => new Promise(resolve => { release = resolve; }), sourceMatches: async () => true, activeTabId: async () => 1,
      choices: async () => [target], save: async () => ({action:'updated' as const,revision:'5'}) });
    const pending = coordinator.observe(uri, source, () => generation === 1);
    await vi.waitFor(() => expect(release).toBeDefined()); generation = 3; release(true);
    expect(await pending).toEqual({ status: 'stale' });
  });
  it('does not admit a delayed observation from an earlier session', async () => {
    let release!: (session: { profileId: string; generation: number; unlocked: boolean }) => void; let generation = 1;
    let calls = 0;
    const coordinator = new TotpCaptureCoordinator({ session: () => ++calls === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve({ profileId: 'user', generation, unlocked: true }),
      current: async () => true, sourceMatches: async () => true, activeTabId: async () => 1, choices: async () => [target], save: async () => ({action:'updated' as const,revision:'5'}) });
    const pending = coordinator.observe(uri, source, () => generation === 1);
    generation = 3; release({ profileId: 'user', generation, unlocked: true });
    expect(await pending).toEqual({ status: 'stale' });
  });
  it('does not start a second concurrent save', async () => {
    const f = fixture(); let finish!: (result: { action: 'updated'; revision: string }) => void;
    f.save.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await f.coordinator.observe(uri, source); const review = await f.coordinator.review();
    if (review.status !== 'ready') throw Error('missing review');
    const first = f.coordinator.save(review.id, review.targets[0]!.id, true);
    await vi.waitFor(() => expect(f.save).toHaveBeenCalledTimes(1));
    expect(await f.coordinator.save(review.id, review.targets[0]!.id, true)).toEqual({ status: 'stale' });
    finish({ action: 'updated', revision: '5' }); await first;
  });
  it('rejects subframes and non-TOTP payloads', async () => {
    const f = fixture(); expect(await f.coordinator.observe(uri, { ...source, frameId: 1 })).toEqual({ status: 'stale' });
    expect(await f.coordinator.observe('123456', source)).toEqual({ status: 'invalid' });
  });
});
it('invalidates an open native view when the fixed candidate lifetime expires', async () => {
  vi.useFakeTimers(); const invalidated = vi.fn();
  try {
    const c = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation: 1, unlocked: true }),
      current: async () => true, sourceMatches: async () => true, activeTabId: async () => 1, choices: async () => [target], save: async () => ({action:'updated' as const,revision:'5'}), invalidated });
    await c.observe(uri, source); await vi.advanceTimersByTimeAsync(180_000);
    expect(invalidated).toHaveBeenCalledOnce(); expect(await c.review()).toEqual({ status: 'empty' });
  } finally { vi.useRealTimers(); }
});
it('refuses to save when current source pixels no longer match the reviewed setup', async () => {
  let matches = true; const save = vi.fn(async () => ({action:'updated' as const,revision:'5'}));
  const c = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation: 1, unlocked: true }),
    current: async () => true, sourceMatches: async () => matches, activeTabId: async () => 1, choices: async () => [target], save });
  await c.observe(uri, source); const review = await c.review(); if (review.status !== 'ready') throw Error('missing');
  matches = false;
  expect(await c.save(review.id, review.targets[0]!.id, true)).toEqual({ status: 'stale' });
  expect(save).not.toHaveBeenCalled(); c.clear();
});
it('keeps a candidate and target choice when the same configuration is represented differently', async () => {
  const f = fixture(); const first = await f.coordinator.observe(uri, source);
  const review = await f.coordinator.review(); if (first.status !== 'accepted' || review.status !== 'ready') throw Error('missing');
  const reordered = 'otpauth://totp/Example%3Aalice?period=30&digits=6&issuer=Example&secret=JBSWY3DPEHPK3PXP';
  expect(await f.coordinator.observe(reordered, source)).toEqual(first);
  expect(await f.coordinator.review()).toEqual(review); f.coordinator.clear();
});
it('rechecks the source when the writer reaches its commit authorization gate', async () => {
  let matches = true, committed = false;
  const c = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation: 1, unlocked: true }),
    current: async () => true, sourceMatches: async () => matches, activeTabId: async () => 1, choices: async () => [target],
    save: async (_totp, _url, _target, authorized) => { matches = false; if (await authorized()) committed = true; else throw Error('stale'); return {action:'updated',revision:'5'}; } });
  await c.observe(uri, source); const review = await c.review(); if (review.status !== 'ready') throw Error('missing');
  expect(await c.save(review.id, review.targets[0]!.id, true)).toEqual({ status: 'stale' });
  expect(committed).toBe(false); c.clear();
});
it('keeps target identifiers stable when two native reviews load concurrently', async () => {
  let release!: (targets: typeof target[]) => void; let calls = 0;
  const c = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation: 1, unlocked: true }),
    current: async () => true, sourceMatches: async () => true, activeTabId: async () => 1,
    choices: () => { calls++; return new Promise(resolve => { release = resolve; }); }, save: async () => ({action:'updated' as const,revision:'5'}) });
  await c.observe(uri, source); const first = c.review(), second = c.review();
  await vi.waitFor(() => expect(release).toBeDefined());
  expect(calls).toBe(1); release([target]);
  const [left, right] = await Promise.all([first, second]);
  expect(left).toEqual(right); c.clear();
});
it('keeps a canceled setup suppressed only for the original fixed lifetime', async () => {
  vi.useFakeTimers();
  try {
    const c = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation: 1, unlocked: true }),
      current: async () => true, sourceMatches: async () => true, activeTabId: async () => 1, choices: async () => [target], save: async () => ({action:'updated' as const,revision:'5'}) });
    const first = await c.observe(uri, source); if (first.status !== 'accepted') throw Error('missing');
    await vi.advanceTimersByTimeAsync(170_000); await c.dismiss(first.id);
    expect(c.invalidateDocument(source.tabId, source.browserDocumentId)).toBe(false);
    expect(await c.observe(uri, source)).toEqual({ status: 'dismissed' });
    expect(await c.save(first.id, 'target', true)).toEqual({ status: 'stale' });
    await vi.advanceTimersByTimeAsync(10_000);
    const afterExpiry = await c.observe(uri, source); expect(afterExpiry.status).toBe('accepted');
    if (afterExpiry.status !== 'accepted') throw Error('missing new candidate');
    expect(afterExpiry.id).not.toBe(first.id); c.clear();
  } finally { vi.useRealTimers(); }
});
it('does not resurrect a canceled candidate when an in-flight review finishes', async () => {
  let release!: (targets: typeof target[]) => void;
  const c = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation: 1, unlocked: true }),
    current: async () => true, sourceMatches: async () => true, activeTabId: async () => 1,
    choices: () => new Promise(resolve => { release = resolve; }), save: async () => ({action:'updated' as const,revision:'5'}) });
  const candidate = await c.observe(uri, source); if (candidate.status !== 'accepted') throw Error('missing');
  const pending = c.review(); await vi.waitFor(() => expect(release).toBeDefined());
  await c.dismiss(candidate.id); release([target]);
  expect(await pending).toEqual({ status: 'empty' }); c.clear();
});
it('retains cancellation when an in-flight source verification fails afterward', async () => {
  let release!: (matches: boolean) => void;
  const c = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation: 1, unlocked: true }),
    current: async () => true, sourceMatches: () => new Promise(resolve => { release = resolve; }),
    activeTabId: async () => 1, choices: async () => [target], save: async () => ({action:'updated' as const,revision:'5'}) });
  const candidate = await c.observe(uri, source); const review = await c.review();
  if (candidate.status !== 'accepted' || review.status !== 'ready') throw Error('missing');
  const saving = c.save(review.id, review.targets[0]!.id, true); await vi.waitFor(() => expect(release).toBeDefined());
  await c.dismiss(candidate.id); release(false); expect(await saving).toEqual({ status: 'stale' });
  expect(await c.observe(uri, source)).toEqual({ status: 'dismissed' }); c.clear();
});
it('returns the exact committed Entry identity without the authenticator secret', async () => {
 const c = new TotpCaptureCoordinator({ session: async () => ({profileId:'user',generation:1,unlocked:true}),
 current: async () => true, sourceMatches: async () => true, activeTabId: async () => 1, choices: async () => [target],
 save: async () => ({action:'updated' as const,revision:'5',entryId:'entry',vaultId:'vault'}) });
 await c.observe(uri,source); const review = await c.review(); if(review.status !== 'ready') throw Error('missing');
 expect(await c.save(review.id,review.targets[0]!.id,true)).toEqual({status:'saved',entryId:'entry',vaultId:'vault'}); c.clear();
});

it('retains manual Entry binding across repeated review and rejects previously offered targets', async () => {
  const save = vi.fn(async () => ({action:'updated' as const,revision:'5'}));
  const c = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation: 1, unlocked: true }), current: async () => true,
    sourceMatches: async () => true, activeTabId: async () => 1, choices: async () => [target, { ...target, entryId: 'other' }], save });
  await c.observe(uri, source);
  const passive = await c.review(); if (passive.status !== 'ready') throw Error('missing');
  const other = passive.targets.find(item => item.entryId === 'other')!;
  await c.review({ vaultId: 'vault', id: 'entry' }, 1);
  const reopened = await c.review();
  expect(reopened).toMatchObject({ entryScope: { vaultId: 'vault', id: 'entry' }, targets: [{ entryId: 'entry' }] });
  expect(await c.save(passive.id, other.id, true)).toEqual({ status: 'stale' });
  expect(save).not.toHaveBeenCalled();
  await c.review({ vaultId: 'wrong-vault', id: 'entry' }, 1);
  expect(await c.review()).toMatchObject({ targets: [] });
  expect(await c.save(passive.id, passive.targets[0]!.id, true)).toEqual({ status: 'stale' });
  c.clear();
});

it('requires explicit mismatch confirmation for a manual Entry target', async () => {
  const save = vi.fn(async () => ({action:'updated' as const,revision:'5'})); const choices = vi.fn(async () => [{ ...target, domainMismatch: true }]);
  const c = new TotpCaptureCoordinator({ session: async () => ({ profileId: 'user', generation: 1, unlocked: true }), current: async () => true,
    sourceMatches: async () => true, activeTabId: async () => 1, choices, save });
  await c.observe(uri, source);
  await c.review();
  const r = await c.review({ id: 'entry', vaultId: 'vault' }, 1); if (r.status !== 'ready') throw Error('missing');
  expect(choices).toHaveBeenLastCalledWith(source.url, { id: 'entry', vaultId: 'vault' });
  expect(r.targets[0]).toMatchObject({ domainMismatch: true });
  expect(await c.save(r.id, r.targets[0]!.id, true)).toEqual({ status: 'confirmation-required' });
  expect(save).not.toHaveBeenCalled();
  expect(await c.save(r.id, r.targets[0]!.id, true, undefined, true)).toEqual({ status: 'saved' });
  expect(save).toHaveBeenCalledWith(expect.anything(), source.url, expect.objectContaining({ entryId: 'entry' }), expect.any(Function), undefined, true);
  c.clear();
});
it('returns safe target presentation and the default creation Vault without revealing the seed', async () => {
 const coordinator = new TotpCaptureCoordinator({session:async()=>({profileId:'p',generation:1,unlocked:true}),current:async()=>true,sourceMatches:async()=>true,activeTabId:async()=>1,
  choices:async()=>[{...target,name:'Work',username:'alice@example.com',icon:'public-asset:site'}, {action:'create',vaultId:'default',label:'Personal',vaultLabel:'Personal',isDefault:true}],
  save:async()=>({action:'updated',revision:'5'})});
 await coordinator.observe(uri,source);const view=await coordinator.review();
 expect(view).toMatchObject({targets:[expect.objectContaining({name:'Work',username:'alice@example.com',icon:'public-asset:site'}),expect.objectContaining({isDefault:true})]});
 expect(JSON.stringify(view)).not.toContain('JBSWY3DPEHPK3PXP');coordinator.clear();
});
it('drops a passive review if its source changes while resolving the site icon', async () => {
 let live=true;
 const coordinator=new TotpCaptureCoordinator({session:async()=>({profileId:'p',generation:1,unlocked:true}),current:async()=>live,sourceMatches:async()=>true,activeTabId:async()=>1,
  choices:async()=>[target],resolveIcon:async()=>{live=false;return 'public-asset:site';},save:async()=>({action:'updated',revision:'5'})});
 await coordinator.observe(uri,source);expect(await coordinator.review()).toEqual({status:'empty'});coordinator.clear();
});

it.each(['live', 'navigated', 'locked'])('persists TOTP mute only for an authorized candidate (%s)', async state => {
  let live = true, unlocked = true;
  const muted = new Set<string>(); const mute = vi.fn(async (_profile: string, site: string) => { muted.add(site); });
  const c = new TotpCaptureCoordinator({ session: async () => ({profileId:'user',generation:1,unlocked}), current: async () => live,
    sourceMatches: async () => true, activeTabId: async () => 1, choices: async () => [target], save: async () => ({action:'updated',revision:'5'}),
    preferences: { isMuted: async (_profile: string, site: string) => muted.has(site), mute } });
  const observed = await c.observe(uri, source); if(observed.status!=='accepted')throw Error('missing candidate');
  if(state==='navigated')live=false; if(state==='locked')unlocked=false;
  expect(await c.dismiss(observed.id, true)).toEqual({status:state==='live'?'dismissed':'stale'});
  if(state==='live') {
    expect(mute).toHaveBeenCalledWith('user','example.com');
    expect(await c.observe(uri, source)).toEqual({status:'dismissed'});
    expect(await c.observe(uri, source, () => true, true)).toMatchObject({status:'accepted'});
  } else expect(mute).not.toHaveBeenCalled();
  c.clear();
});

it('matches the page-reported setup only after the worker parses it with the core', () => {
  const expected = parseCapturedTotp(uri)!;
  expect(totpPageMatches(uri, expected)).toBe(true);
  expect(totpPageMatches('otpauth://totp/Example%3Aalice?issuer=Example&digits=6&secret=JBSWY3DPEHPK3PXP', expected)).toBe(true);
  expect(totpPageMatches(uri.replace('JBSWY3DPEHPK3PXP', 'KRSXG5DSNFXGOIDB'), expected)).toBe(false);
  expect(totpPageMatches('otpauth://totp/x?secret=!', expected)).toBe(false);
  expect(totpPageMatches(null, expected)).toBe(false);
  expect(totpPageMatches(true, expected)).toBe(false);
});
