import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useConsentStore } from './consent';
import { useModelerStore } from './modelerStore';
import { useViewportStore } from './viewportStore';
import { decodeProjectDocument } from '../types/documentDecoder';
import {
  assertBackupRevision,
  currentProjectJSON,
  deleteLocalBackup,
  loadFromLocal,
  openLocalBackup,
  readLocalBackupForMove,
  readLocalBackupJSON,
  writeLocalBackupJSON,
  saveToLocal,
  setLocalBackupBackendForTests,
  startLocalAutoSave,
  stopLocalAutoSave,
  useLocalBackupStore,
  type LocalBackupBackend,
  type LocalBackupRecord,
} from './localPersist';

class MemoryBackend implements LocalBackupBackend {
  current: LocalBackupRecord | null = null;
  previous: LocalBackupRecord | null = null;
  cleared: { cleared: true; revision: string } | null = null;
  readError: Error | null = null;
  writeError: Error | null = null;

  async read() {
    if (this.readError) throw this.readError;
    return { current: this.current ?? this.cleared, previous: this.previous };
  }

  async write(record: LocalBackupRecord, expected: string | null) {
    assertBackupRevision(this.current ?? this.cleared, expected);
    if (this.writeError) throw this.writeError;
    if (this.current) this.previous = this.current;
    this.current = record;
    this.cleared = null;
  }

  async clear(expected: string | null, revision: string) {
    assertBackupRevision(this.current ?? this.cleared, expected);
    this.cleared = { cleared: true, revision };
    this.current = null;
    this.previous = null;
  }
}

const project = (name: string, payload = '') => JSON.stringify({
  projectName: name,
  tree: { id: 'box', kind: 'box', label: 'Box', params: { width: 10 }, children: [], enabled: true, data: { payload } },
});

describe('IndexedDB local recovery', () => {
  let backend: MemoryBackend;
  const local = new Map<string, string>();

  beforeEach(() => {
    stopLocalAutoSave();
    backend = new MemoryBackend();
    setLocalBackupBackendForTests(backend);
    local.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => { local.set(key, value); },
      removeItem: (key: string) => { local.delete(key); },
      clear: () => local.clear(),
      key: (index: number) => [...local.keys()][index] ?? null,
      get length() { return local.size; },
    });
    useConsentStore.setState({ granted: true, pendingReason: null });
    useModelerStore.getState().resetDocument(null, 'Untitled');
    useViewportStore.getState().setNamedViews([]);
  });

  it('protects both slots and keeps in-memory edits when another tab saves', async () => {
    const savedAt = '2026-09-05T10:00:00.000Z';
    const first = { json: project('Initial'), savedAt, revision: 'a' };
    backend.current = first;
    await loadFromLocal();
    useModelerStore.getState().setProjectName('This tab');

    // Same wall-clock timestamp, distinct commit. Merely listing projects must
    // not advance the editor's base revision.
    const other = { json: project('Other tab'), savedAt, revision: 'b' };
    await backend.write(other, 'a');
    expect(await readLocalBackupJSON()).toBe(other.json);
    await expect(saveToLocal()).resolves.toBe(false);
    expect(useLocalBackupStore.getState().status).toBe('conflict');
    expect(useLocalBackupStore.getState().error).toMatch(/another tab/i);
    expect(JSON.parse(currentProjectJSON()).projectName).toBe('This tab');
    expect(await backend.read()).toEqual({ current: other, previous: first });

    const write = vi.spyOn(backend, 'write');
    await expect(saveToLocal()).resolves.toBe(false);
    await expect(writeLocalBackupJSON(project('Import'))).rejects.toThrow(/another tab/i);
    expect(write).not.toHaveBeenCalled();

    await expect(loadFromLocal()).resolves.toBe(true);
    expect(useModelerStore.getState().projectName).toBe('Other tab');
    useModelerStore.getState().setProjectName('After recovery');
    await expect(saveToLocal()).resolves.toBe(true);
    expect(backend.previous).toEqual(other);
  });

  it('refuses a stale delete and a stale explicit import, even from initially empty tabs', async () => {
    const other = { json: project('Other tab'), savedAt: 'today', revision: 'other' };
    expect(await loadFromLocal()).toBe(false);
    await backend.write(other, null);
    await expect(deleteLocalBackup()).rejects.toThrow(/another tab/i);
    expect(backend.current).toEqual(other);

    setLocalBackupBackendForTests(backend);
    await expect(writeLocalBackupJSON(project('Import'))).rejects.toThrow(/another tab/i);
    expect(backend.current).toEqual(other);
    expect(backend.previous).toBeNull();
  });

  it('detects create-then-clear in another tab and can save again after an empty restore', async () => {
    expect(await loadFromLocal()).toBe(false);
    await backend.write({ json: project('Temporary'), savedAt: 'today', revision: 'a' }, null);
    await backend.clear('a', 'b');
    expect(await saveToLocal()).toBe(false);
    expect(useLocalBackupStore.getState().status).toBe('conflict');
    expect(backend.current).toBeNull();

    expect(await loadFromLocal()).toBe(false);
    expect(useLocalBackupStore.getState().status).toBe('idle');
    expect(await saveToLocal()).toBe(true);
    await deleteLocalBackup();
    expect(await readLocalBackupJSON()).toBeNull();
    expect(await saveToLocal()).toBe(true);
  });

  it('orders overlapping saves and advances only after a successful write', async () => {
    backend.current = { json: project('Pre-revision version'), savedAt: 'yesterday' };
    await loadFromLocal();
    useModelerStore.getState().setProjectName('First');
    const first = saveToLocal();
    useModelerStore.getState().setProjectName('Second');
    const second = saveToLocal();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(JSON.parse(backend.previous!.json).projectName).toBe('First');
    expect(JSON.parse(backend.current!.json).projectName).toBe('Second');
    expect(backend.current!.revision).not.toBe(backend.previous!.revision);

    backend.writeError = new Error('temporarily unavailable');
    expect(await saveToLocal()).toBe(false);
    backend.writeError = null;
    expect(await saveToLocal()).toBe(true);
  });

  it('does not lose fast edits while the initial restore is pending', async () => {
    backend.current = { json: project('Found later'), savedAt: 'yesterday', revision: 'old' };
    const starting = startLocalAutoSave();
    useModelerStore.getState().setProjectName('Already editing');
    await starting;
    expect(useModelerStore.getState().projectName).toBe('Already editing');
    expect(useLocalBackupStore.getState().status).toBe('conflict');
    expect(await saveToLocal()).toBe(false);
    expect(backend.current.revision).toBe('old');
    stopLocalAutoSave();
  });

  it('saves edits during empty startup and cancels a pending save on deletion', async () => {
    vi.useFakeTimers();
    try {
      const starting = startLocalAutoSave();
      useModelerStore.getState().setProjectName('First edit');
      await starting;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(backend.current?.json).toContain('First edit');
      useModelerStore.getState().setProjectName('Pending');
      expect(useLocalBackupStore.getState().status).toBe('saving');
      await deleteLocalBackup();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(backend.current).toBeNull();
      expect(backend.previous).toBeNull();
      useModelerStore.getState().setProjectName('New edit');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(backend.current?.json).toContain('New edit');
    } finally {
      stopLocalAutoSave();
      vi.useRealTimers();
    }
  });

  it('keeps the saving indicator while a new edit is waiting behind an in-flight write', async () => {
    vi.useFakeTimers();
    try {
      await startLocalAutoSave();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const write = backend.write.bind(backend);
      const writes = vi.spyOn(backend, 'write').mockImplementationOnce(async (record, expected) => {
        await gate;
        await write(record, expected);
      });
      useModelerStore.getState().setProjectName('First');
      await vi.advanceTimersByTimeAsync(1000);
      expect(writes).toHaveBeenCalledOnce();
      useModelerStore.getState().setProjectName('Second');
      release();
      await vi.advanceTimersByTimeAsync(999);
      expect(backend.current?.json).toContain('First');
      expect(useLocalBackupStore.getState().status).toBe('saving');
      await vi.advanceTimersByTimeAsync(1);
      expect(backend.current?.json).toContain('Second');
      expect(useLocalBackupStore.getState().status).toBe('saved');
    } finally {
      stopLocalAutoSave();
      vi.useRealTimers();
    }
  });

  it('adopts the new draft revision only after successfully opening it, without resaving it', async () => {
    vi.useFakeTimers();
    try {
      await startLocalAutoSave();
      const draft = { json: project('Remote'), savedAt: 'today', revision: 'latest' };
      await backend.write(draft, null);
      await expect(openLocalBackup(() => { throw new Error('Cannot apply'); })).rejects.toThrow('Cannot apply');
      expect(await saveToLocal()).toBe(false);
      expect(useLocalBackupStore.getState().status).toBe('conflict');

      await openLocalBackup(json => useModelerStore.getState().fromJSON(json));
      expect(useModelerStore.getState().projectName).toBe('Remote');
      expect(useLocalBackupStore.getState().status).toBe('saved');
      await vi.advanceTimersByTimeAsync(1000);
      expect(backend.current).toEqual(draft);

      useModelerStore.getState().setProjectName('Edited');
      await vi.advanceTimersByTimeAsync(1000);
      expect(backend.current?.json).toContain('Edited');
      expect(backend.previous).toEqual(draft);
    } finally {
      stopLocalAutoSave();
      vi.useRealTimers();
    }
  });

  it('rejects an explicit draft open if edits arrive before it can apply', async () => {
    await startLocalAutoSave();
    try {
      await backend.write({ json: project('Other tab'), savedAt: 'today', revision: 'latest' }, null);
      const apply = vi.fn();
      const opening = openLocalBackup(apply);
      useModelerStore.getState().setProjectName('Newer edit');
      await expect(opening).rejects.toThrow(/changed while opening/);
      expect(apply).not.toHaveBeenCalled();
      expect(await saveToLocal()).toBe(false);
      expect(backend.current?.json).toContain('Other tab');
    } finally {
      stopLocalAutoSave();
    }
  });

  it('only deletes an uploaded draft if the source is unchanged and no edit is pending', async () => {
    vi.useFakeTimers();
    try {
      await startLocalAutoSave();
      await saveToLocal();
      const uploading = await readLocalBackupForMove();
      const slowerUpload = await readLocalBackupForMove();
      useModelerStore.getState().setProjectName('Changed during upload');
      expect(await uploading!.removeIfUnchanged()).toBe(false);
      expect(await (await readLocalBackupForMove())!.removeIfUnchanged()).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await slowerUpload!.removeIfUnchanged()).toBe(false);
      expect(backend.current?.json).toContain('Changed during upload');

      const unchanged = await readLocalBackupForMove();
      expect(await unchanged!.removeIfUnchanged()).toBe(true);
      expect(await readLocalBackupJSON()).toBeNull();
    } finally {
      stopLocalAutoSave();
      vi.useRealTimers();
    }
  });

  it('stores projects larger than typical localStorage limits', async () => {
    useModelerStore.getState().fromJSON(project('Large', 'x'.repeat(6 * 1024 * 1024)));

    await expect(saveToLocal()).resolves.toBe(true);

    expect(backend.current!.json.length).toBeGreaterThan(5 * 1024 * 1024);
    expect(backend.current!.validated).toBe(true);
    expect(backend.current!.json).not.toContain('\n');
    expect(useLocalBackupStore.getState().status).toBe('saved');
  });

  it('makes quota or unavailable-storage failures visible and actionable', async () => {
    backend.writeError = new DOMException('quota exceeded', 'QuotaExceededError');

    await expect(saveToLocal()).resolves.toBe(false);

    const state = useLocalBackupStore.getState();
    expect(state.status).toBe('failed');
    expect(state.error).toMatch(/quota exceeded/i);
    expect(state.error).toMatch(/download the project/i);
  });

  it('migrates a valid legacy localStorage project only after durable write', async () => {
    localStorage.setItem('sinter_local_project', project('Legacy'));

    await expect(loadFromLocal()).resolves.toBe(true);

    expect(backend.current?.json).toContain('Legacy');
    expect(localStorage.getItem('sinter_local_project')).toBeNull();
    expect(useModelerStore.getState().projectName).toBe('Legacy');
  });

  it('keeps the legacy copy when migration storage is unavailable', async () => {
    backend.writeError = new Error('private mode denied storage');
    localStorage.setItem('sinter_local_project', project('Still Safe'));

    await expect(loadFromLocal()).resolves.toBe(true);

    expect(localStorage.getItem('sinter_local_project')).not.toBeNull();
    expect(useModelerStore.getState().projectName).toBe('Still Safe');
    expect(useLocalBackupStore.getState().status).toBe('failed');
  });

  it('falls back to the previous valid snapshot when current is corrupt', async () => {
    backend.current = { json: '{broken', savedAt: '2026-09-05T10:00:00.000Z' };
    backend.previous = { json: project('Previous Good'), savedAt: '2026-09-05T09:00:00.000Z' };

    await expect(loadFromLocal()).resolves.toBe(true);

    expect(useModelerStore.getState().projectName).toBe('Previous Good');
    expect(useLocalBackupStore.getState().error).toMatch(/recovered/i);
    // The expected revision still belongs to the corrupt head, not the fallback.
    expect(await saveToLocal()).toBe(true);
  });

  it('reports unavailable storage when no legacy recovery exists', async () => {
    backend.readError = new Error('IndexedDB unavailable');

    await expect(loadFromLocal()).resolves.toBe(false);

    expect(useLocalBackupStore.getState().status).toBe('failed');
    expect(useLocalBackupStore.getState().error).toMatch(/IndexedDB unavailable/i);
  });

  it('backs up view-only changes and coalesces them with model edits', async () => {
    vi.useFakeTimers();
    const write = vi.spyOn(backend, 'write');
    await startLocalAutoSave();
    useModelerStore.getState().setProjectName('Views');
    useViewportStore.getState().addNamedView({
      id: 'front', name: 'Front', createdAt: '2026-09-06T00:00:00.000Z',
      position: [0, 0, 10], target: [0, 0, 0], up: [0, 1, 0],
      projection: 'orthographic', verticalSpan: 40,
      clipping: { enabled: false, axis: 'x', position: 0, flip: false },
    });

    await vi.advanceTimersByTimeAsync(1_000);

    expect(write).toHaveBeenCalledOnce();
    expect(decodeProjectDocument(JSON.parse(backend.current!.json)).views).toHaveLength(1);
    stopLocalAutoSave();
    vi.useRealTimers();
  });

  it('round-trips pinned measurements through browser storage', async () => {
    const pin = {
      id: 'm1', createdAt: '2026-09-06T00:00:00.000Z',
      anchors: [{ nodeId: 'missing-after-edit', normalized: [0.5, 0.5, 0.5] as [number, number, number], fallback: [1, 2, 3] as [number, number, number] }],
    };
    useViewportStore.setState({ pinnedMeasurements: [pin] });
    await expect(saveToLocal()).resolves.toBe(true);
    useViewportStore.setState({ pinnedMeasurements: [] });

    await expect(loadFromLocal()).resolves.toBe(true);

    expect(useViewportStore.getState().pinnedMeasurements).toEqual([pin]);
  });

  it('stops listening to both project and named-view changes', async () => {
    vi.useFakeTimers();
    const write = vi.spyOn(backend, 'write');
    await startLocalAutoSave();
    stopLocalAutoSave();
    useModelerStore.getState().setProjectName('Not saved');
    useViewportStore.getState().setNamedViews([]);

    await vi.advanceTimersByTimeAsync(2_000);

    expect(write).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
