import type { LocalProjectDestination } from './projectTransfer';
import { decodeProjectDocument, MAX_PROJECT_JSON_CHARS } from '../types/documentDecoder';
import { LOCAL_BACKUP_STORE, openBrowserDB } from './browserDb';

export interface LocalCopy {
  id: string;
  name: string;
  savedAt: string;
}

// Keep explicit copies separate from the rotating current/previous autosave.
// Small metadata records let Projects list copies without loading every mesh.
const META = 'copy-meta:';
const DATA = 'copy:';

async function changeCopy(id: string, copy?: { meta: LocalCopy; json: string }): Promise<void> {
  const db = await openBrowserDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(LOCAL_BACKUP_STORE, 'readwrite');
    const store = tx.objectStore(LOCAL_BACKUP_STORE);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Browser storage transaction aborted'));
    if (copy) {
      store.add(copy.json, DATA + id);
      store.add(copy.meta, META + id);
    } else {
      store.delete(DATA + id);
      store.delete(META + id);
    }
  });
}

export async function createLocalCopy(json: string): Promise<string> {
  // A replacement can immediately discard the editor state. Only allow a
  // snapshot that can be read back with the regular project decoder.
  if (json.length > MAX_PROJECT_JSON_CHARS) throw new Error('Project exceeds the supported file size');
  const { projectName } = decodeProjectDocument(JSON.parse(json));
  const meta = { id: crypto.randomUUID(), name: projectName, savedAt: new Date().toISOString() };
  await changeCopy(meta.id, { meta, json });
  return meta.id;
}

export async function listLocalCopies(): Promise<LocalCopy[]> {
  const db = await openBrowserDB();
  return new Promise((resolve, reject) => {
    const store = db.transaction(LOCAL_BACKUP_STORE).objectStore(LOCAL_BACKUP_STORE);
    const request = store.getAll(IDBKeyRange.bound(META, META + '\uffff'));
    request.onsuccess = () => {
      const copies: LocalCopy[] = request.result.filter((entry) =>
        typeof entry?.id === 'string' && entry.id !== 'local_default' &&
        typeof entry.name === 'string' && typeof entry.savedAt === 'string');
      resolve(copies.sort((a, b) => b.savedAt.localeCompare(a.savedAt)));
    };
    request.onerror = () => reject(request.error);
  });
}

export async function readLocalCopy(id: string): Promise<string> {
  const db = await openBrowserDB();
  return new Promise((resolve, reject) => {
    const request = db.transaction(LOCAL_BACKUP_STORE).objectStore(LOCAL_BACKUP_STORE).get(DATA + id);
    request.onsuccess = () => {
      if (typeof request.result === 'string') resolve(request.result);
      else reject(new Error('This local copy is no longer available'));
    };
    request.onerror = () => reject(request.error);
  });
}

export function deleteLocalCopy(id: string): Promise<void> {
  return changeCopy(id);
}

// A transfer owns a new independent copy. The editor's next autosave must
// never replace the only remaining version of a project moved off the cloud.
export function newLocalCopyDestination(): LocalProjectDestination {
  let id: string | undefined;
  return {
    read: async () => id ? readLocalCopy(id) : null,
    write: async json => { id = await createLocalCopy(json); },
    clear: async () => { if (id) await deleteLocalCopy(id); },
  };
}
