import { decodeProjectDocument, MAX_PROJECT_JSON_CHARS } from '../types/documentDecoder';
import { triggerDownload } from '../utils/download';

/** Session-only capability. Never include this in a serialized project. */
export interface ProjectFileLink {
  readonly handle: FileSystemFileHandle;
  readonly revision: string;
}

export class ProjectFileConflictError extends Error {
  constructor() {
    super('The project file changed outside this editor. Reopen it or save a separate copy.');
    this.name = 'ProjectFileConflictError';
  }
}

type PickerOptions = { types: { description: string; accept: Record<string, string[]> }[] };
type PickerWindow = Window & {
  showOpenFilePicker?: (options: PickerOptions) => Promise<FileSystemFileHandle[]>;
  showSaveFilePicker?: (options: PickerOptions & { suggestedName: string }) => Promise<FileSystemFileHandle>;
};

function pickerOptions(): PickerOptions {
  return { types: [{ description: 'Sinter project', accept: { 'application/json': ['.sinter.json', '.json'] } }] };
}

function nativeBrowser(): PickerWindow | undefined {
  try {
    // File pickers are forbidden in cross-origin preview frames. A sandbox
    // can also throw on access to top.location or the digest implementation.
    if (typeof window === 'undefined' || typeof window.crypto?.subtle?.digest !== 'function') return;
    if (window.top !== window && window.top?.location.origin !== window.location.origin) return;
    return window as PickerWindow;
  } catch { return undefined; }
}

export function supportsProjectFileSave(): boolean {
  return typeof nativeBrowser()?.showSaveFilePicker === 'function';
}

function baseName(name: string): string {
  const clean = name.trim().replace(/(?:\.sinter)?\.json$/i, '')
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '-')
    .replace(/^[.\s]+/, '');
  // Allow for up to four UTF-8 bytes per character and the compound suffix.
  const stem = Array.from(clean).slice(0, 60).join('').replace(/[.\s]+$/, '') || 'Untitled';
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(stem) ? '_' + stem : stem;
}

function checkSize(size: number) {
  if (size > MAX_PROJECT_JSON_CHARS) throw new Error('Project file exceeds the supported size limit');
}

function decode(json: string, name: string) {
  let value: unknown;
  try { value = JSON.parse(json); }
  catch { throw new Error('The project file contains invalid JSON'); }
  return decodeProjectDocument(value, baseName(name));
}

function projectBytes(name: string, json: string) {
  checkSize(json.length);
  const bytes = new TextEncoder().encode(json);
  checkSize(bytes.byteLength);
  // Reject lone surrogate replacement and validate the exact outgoing document.
  if (new TextDecoder().decode(bytes) !== json) throw new Error('Invalid project text encoding');
  decode(json, name);
  return bytes;
}

async function readBytes(file: File) {
  checkSize(file.size);
  return new Uint8Array(await file.arrayBuffer());
}

async function revision(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

function pickInput(): Promise<File | null> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.hidden = true;
    const finish = () => {
      const file = input.files?.[0] ?? null;
      input.remove();
      resolve(file);
    };
    input.onchange = finish;
    input.oncancel = finish;
    document.body.appendChild(input);
    try { input.click(); }
    catch (error) { input.remove(); reject(error); }
  });
}

function errorName(error: unknown) {
  return error && typeof error === 'object' && 'name' in error ? error.name : undefined;
}

function saveError(error: unknown): never {
  const name = errorName(error);
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    throw new Error('File access denied. Allow access or use Download to keep a separate copy.');
  }
  throw error;
}

export async function pickProjectFile(): Promise<{
  document: ReturnType<typeof decodeProjectDocument>;
  link: ProjectFileLink | null;
} | null> {
  const browser = nativeBrowser();
  let handle: FileSystemFileHandle | undefined;
  let file: File | null;
  if (browser?.showOpenFilePicker) {
    try { [handle] = await browser.showOpenFilePicker(pickerOptions()); }
    catch (error) { if (errorName(error) === 'AbortError') return null; throw error; }
    if (!handle) return null;
    file = await handle.getFile();
  } else {
    file = await pickInput();
    if (!file) return null;
  }
  const bytes = await readBytes(file);
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const document = decode(json, file.name);
  return { document, link: handle ? { handle, revision: await revision(bytes) } : null };
}

export function downloadProjectFile(name: string, json: string): void {
  const bytes = projectBytes(name, json);
  triggerDownload(new Blob([bytes], { type: 'application/json' }), baseName(name) + '.sinter.json');
}

type SaveResult = { kind: 'saved'; link: ProjectFileLink } | { kind: 'download' } | null;

async function diskRevision(handle: FileSystemFileHandle): Promise<string> {
  return revision(await readBytes(await handle.getFile()));
}

export async function saveProjectFile(
  name: string, json: string, link?: ProjectFileLink, stillCurrent: () => boolean = () => true,
): Promise<SaveResult> {
  if (!stillCurrent()) return null;
  const browser = nativeBrowser();
  if (!browser || (!link && !browser.showSaveFilePicker)) {
    downloadProjectFile(name, json);
    return { kind: 'download' };
  }
  const bytes = projectBytes(name, json);
  let handle: FileSystemFileHandle;
  let expected: string;
  if (link) {
    handle = link.handle;
    expected = link.revision;
  } else {
    try {
      handle = await browser.showSaveFilePicker!({ ...pickerOptions(), suggestedName: baseName(name) + '.sinter.json' });
    } catch (error) {
      if (errorName(error) === 'AbortError') return null;
      saveError(error);
    }
    expected = await diskRevision(handle).catch(saveError);
  }

  async function write(): Promise<SaveResult> {
    if (!stillCurrent()) return null;
    if (await diskRevision(handle) !== expected) throw new ProjectFileConflictError();
    if (!stillCurrent()) return null;
    // Browser file writes are staged until close. Request exclusive access
    // where supported, then recheck the disk after staging the new bytes.
    const options = { keepExistingData: false, mode: 'exclusive' };
    const stream = await handle.createWritable(options);
    let closed = false;
    try {
      if (!stillCurrent()) return null;
      await stream.write(bytes);
      if (await diskRevision(handle) !== expected) throw new ProjectFileConflictError();
      if (!stillCurrent()) return null;
      await stream.close();
      closed = true;
    } finally {
      if (!closed) await stream.abort().catch(() => {});
    }
    const written = await diskRevision(handle);
    if (written !== await revision(bytes)) throw new Error('The saved project file could not be verified');
    return { kind: 'saved', link: { handle, revision: written } };
  }

  // One lock across tabs also covers distinct handles to the same file.
  try {
    return await (navigator.locks ? navigator.locks.request('sinter-project-file-write', write) : write());
  } catch (error) {
    saveError(error);
  }
}
