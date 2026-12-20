import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_PROJECT_JSON_CHARS } from '../types/documentDecoder';
import { triggerDownload } from '../utils/download';
import {
  downloadProjectFile, pickProjectFile, ProjectFileConflictError, saveProjectFile, supportsProjectFileSave,
} from './projectFiles';

vi.mock('../utils/download', () => ({ triggerDownload: vi.fn() }));

const first = '{"version":2,"projectName":"Plate 1","tree":null}';
const next = first.replace('Plate 1', 'Plate 2');

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('showOpenFilePicker', undefined);
  vi.stubGlobal('showSaveFilePicker', undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function disk(initial = first) {
  // Like the browser's staged stream, only close() replaces the disk contents.
  const file = { text: initial };
  let staged = '';
  const stream = {
    write: vi.fn(async (bytes: Uint8Array) => { staged = new TextDecoder().decode(bytes); }),
    close: vi.fn(async () => { file.text = staged; }),
    abort: vi.fn(async () => {}),
  };
  const handle = {
    name: 'Part.sinter.json',
    getFile: vi.fn(async () => new File([file.text], 'Part.sinter.json', { lastModified: 10 })),
    createWritable: vi.fn(async () => stream),
  };
  vi.stubGlobal('showOpenFilePicker', async () => [handle]);
  return { handle, stream, file };
}

describe('portable project files', () => {
  it('imports a legacy file without retaining an input or a write handle', async () => {
    const pending = pickProjectFile();
    const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { value: [new File(['{"tree":null}'], 'Gear.sinter.json')] });
    input.dispatchEvent(new Event('change'));
    expect(await pending).toMatchObject({ link: null, document: { version: 2, projectName: 'Gear' } });
    expect(input.isConnected).toBe(false);
    const cancel = pickProjectFile();
    document.querySelector('input[type=file]')!.dispatchEvent(new Event('cancel'));
    await expect(cancel).resolves.toBeNull();
    expect(document.querySelector('input[type=file]')).toBeNull();
  });

  it('uses a safe filename and distinguishes a download from a verified save', async () => {
    expect(supportsProjectFileSave()).toBe(false);
    expect(await saveProjectFile('../A:B?.sinter.json', first)).toEqual({ kind: 'download' });
    const [blob, filename] = vi.mocked(triggerDownload).mock.calls[0];
    expect(filename).toBe('-A-B-.sinter.json');
    expect(await blob.text()).toBe(first);
    downloadProjectFile('CON', first);
    expect(vi.mocked(triggerDownload).mock.calls[1][1]).toBe('_CON.sinter.json');
    downloadProjectFile('板'.repeat(300), first);
    expect(new TextEncoder().encode(vi.mocked(triggerDownload).mock.calls[2][1]).length).toBeLessThan(256);
  });

  it('distinguishes picker cancellation from denied access', async () => {
    const cancelled = vi.fn().mockRejectedValue(new DOMException('Cancelled', 'AbortError'));
    vi.stubGlobal('showOpenFilePicker', cancelled);
    vi.stubGlobal('showSaveFilePicker', cancelled);
    await expect(pickProjectFile()).resolves.toBeNull();
    await expect(saveProjectFile('Draft', first)).resolves.toBeNull();
    cancelled.mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
    await expect(pickProjectFile()).rejects.toThrow('Denied');
    await expect(saveProjectFile('Draft', first)).rejects.toThrow(/denied.*Download/);
    expect(triggerDownload).not.toHaveBeenCalled();
  });

  it('avoids native pickers in embedded cross-origin frames or when file digests are unavailable', async () => {
    const picker = vi.fn();
    vi.stubGlobal('window', {
      crypto: webcrypto, top: { get location() { throw new DOMException('Cross-origin', 'SecurityError'); } },
      showOpenFilePicker: picker, showSaveFilePicker: picker,
    });
    expect(supportsProjectFileSave()).toBe(false);
    const pending = pickProjectFile();
    document.querySelector('input[type=file]')!.dispatchEvent(new Event('cancel'));
    await expect(pending).resolves.toBeNull();
    await expect(saveProjectFile('Embedded', first)).resolves.toEqual({ kind: 'download' });
    vi.stubGlobal('window', { crypto: {}, showSaveFilePicker: picker });
    expect(supportsProjectFileSave()).toBe(false);
    await expect(saveProjectFile('Offline', first)).resolves.toEqual({ kind: 'download' });
    expect(picker).not.toHaveBeenCalled();
    expect(triggerDownload).toHaveBeenCalledTimes(2);
  });

  it('reports denied write permission before a stream exists and does not start a silent download', async () => {
    const { handle, file } = disk();
    const { link } = (await pickProjectFile())!;
    handle.createWritable.mockRejectedValueOnce(new DOMException('No access', 'NotAllowedError'));
    await expect(saveProjectFile('Draft', next, link!)).rejects.toThrow(/denied.*Download/);
    expect(file.text).toBe(first);
    expect(triggerDownload).not.toHaveBeenCalled();
  });

  it('rejects oversized files before reading and invalid documents before choosing a destination', async () => {
    const { handle } = disk();
    const input = new File([first], 'large.json');
    const read = vi.spyOn(input, 'arrayBuffer');
    Object.defineProperty(input, 'size', { value: MAX_PROJECT_JSON_CHARS + 1 });
    handle.getFile.mockResolvedValueOnce(input);
    await expect(pickProjectFile()).rejects.toThrow(/size limit/);
    expect(read).not.toHaveBeenCalled();
    handle.getFile.mockResolvedValueOnce(new File(['{"tree":{"kind":"unknown"}}'], 'bad.json'));
    await expect(pickProjectFile()).rejects.toThrow(/validation/);
    handle.getFile.mockResolvedValueOnce(new File([Uint8Array.of(0xff)], 'invalid.json'));
    await expect(pickProjectFile()).rejects.toThrow();
    const picker = vi.fn();
    vi.stubGlobal('showSaveFilePicker', picker);
    await expect(saveProjectFile('Bad', '{"version":123}')).rejects.toThrow(/validation/);
    await expect(saveProjectFile('Bad', first.replace('Plate', '\ud800'))).rejects.toThrow(/encoding/);
    expect(() => downloadProjectFile('Bad', 'not JSON')).toThrow(/invalid JSON/);
    expect(picker).not.toHaveBeenCalled();
    expect(triggerDownload).not.toHaveBeenCalled();
  });

  it('verifies committed bytes and updates a linked file without reopening the picker', async () => {
    const { file, handle } = disk('');
    const picker = vi.fn(async () => handle);
    vi.stubGlobal('showSaveFilePicker', picker);
    expect(supportsProjectFileSave()).toBe(true);
    const initial = await saveProjectFile('My part', first);
    if (initial?.kind !== 'saved') throw new Error('Expected a verified save');
    expect(picker).toHaveBeenCalledWith(expect.objectContaining({ suggestedName: 'My part.sinter.json' }));
    expect(file.text).toBe(first);
    const saved = await saveProjectFile('My part', next, initial.link);
    expect(file.text).toBe(next);
    expect(picker).toHaveBeenCalledOnce();
    expect(saved).toEqual({ kind: 'saved', link: (await pickProjectFile())!.link });
  });

  it('detects same-size, same-timestamp external edits before requesting write access', async () => {
    const { file, handle } = disk();
    const { link } = (await pickProjectFile())!;
    file.text = next;
    await expect(saveProjectFile('Part', first, link!)).rejects.toBeInstanceOf(ProjectFileConflictError);
    expect(handle.createWritable).not.toHaveBeenCalled();
    expect(file.text).toBe(next);
  });

  it('aborts the staged stream when the disk or the active document changes', async () => {
    const { file, stream } = disk();
    const { link } = (await pickProjectFile())!;
    let current = true;
    stream.write.mockImplementationOnce(async () => { current = false; });
    await expect(saveProjectFile('Part', next, link!, () => current)).resolves.toBeNull();
    expect(file.text).toBe(first);
    stream.write.mockImplementationOnce(async () => { file.text = first.replace('Plate', 'Other'); });
    await expect(saveProjectFile('Part', next, link!)).rejects.toBeInstanceOf(ProjectFileConflictError);
    expect(stream.abort).toHaveBeenCalledTimes(2);
    expect(stream.close).not.toHaveBeenCalled();
    expect(file.text).toContain('Other');
  });

  it('propagates write errors, aborts incomplete saves and never reports a failed read-back as saved', async () => {
    const { stream } = disk();
    const { link } = (await pickProjectFile())!;
    stream.write.mockRejectedValueOnce(new Error('Full'));
    await expect(saveProjectFile('Part', next, link!)).rejects.toThrow('Full');
    stream.close.mockRejectedValueOnce(new Error('Cannot commit'));
    await expect(saveProjectFile('Part', next, link!)).rejects.toThrow('Cannot commit');
    expect(stream.abort).toHaveBeenCalledTimes(2);
    stream.close.mockResolvedValueOnce(undefined);
    await expect(saveProjectFile('Part', next, link!)).rejects.toThrow(/verified/);
    expect(triggerDownload).not.toHaveBeenCalled();
  });

  it('checks the revision inside the Web Lock so competing saves cannot overwrite the winner', async () => {
    const { file, stream } = disk();
    const { link } = (await pickProjectFile())!;
    let tail = Promise.resolve<unknown>(undefined);
    const request = vi.fn((_key: string, write: () => Promise<unknown>) => tail = tail.then(write));
    vi.stubGlobal('navigator', { locks: { request } });
    const winner = saveProjectFile('Part', next, link!);
    const loser = saveProjectFile('Part', first, link!);
    await expect(winner).resolves.toMatchObject({ kind: 'saved' });
    await expect(loser).rejects.toBeInstanceOf(ProjectFileConflictError);
    expect(request).toHaveBeenCalledTimes(2);
    expect(stream.close).toHaveBeenCalledOnce();
    expect(file.text).toBe(next);
  });
});
