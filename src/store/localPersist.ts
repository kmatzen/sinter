import { create } from 'zustand';
import { v4 as uuid } from 'uuid';
import { openBrowserDB, LOCAL_BACKUP_STORE } from '../storage/browserDb';
import { useModelerStore } from './modelerStore';
import { ensureConsent, hasConsent } from './consent';
import type { ProjectCheckpoint, ProviderName } from '../storage/types';
import { decodeProjectDocument, MAX_PROJECT_JSON_CHARS, type DecodedProject } from '../types/documentDecoder';
import { useViewportStore } from './viewportStore';
import { useProjectComponentStore } from './componentLibrary';
import { useConfigurationStore } from './configurationStore';
import { parametersForConfiguration } from '../types/configuration';

const LEGACY_STORAGE_KEY = 'sinter_local_project';
const CURRENT_KEY = 'current';
const PREVIOUS_KEY = 'previous';

/** Only the browser's private recovery envelope carries this association.
 * Neither the portable project JSON nor a transfer/import can supply one. */
export interface LocalCloudLink {
  provider: ProviderName;
  accountId: string;
  projectId: string;
  remoteName: string;
  revision: string;
  dirty: boolean;
}

type BackupDetails = { checkpoints?: ProjectCheckpoint[]; cloud?: LocalCloudLink };
type RestoreOptions = {
  canRestore?: () => boolean;
  onRestored?: (body: DecodedProject, cloud?: LocalCloudLink) => void;
};

export interface LocalBackupRecord {
  cloud?: LocalCloudLink;
  json: string;
  savedAt: string;
  /** Pre-revision records use savedAt until their first successful replacement. */
  revision?: string;
  /** Written only after trusted construction/full validation; restore validates again. */
  validated?: true;
}

// A clear removes both documents but leaves a revision. An old tab that
// originally saw an empty database must still notice a create-then-delete.
type ClearedBackup = { cleared: true; revision: string };
type Revision = string | null;

export interface LocalBackupSlots {
  current: LocalBackupRecord | ClearedBackup | null;
  previous: LocalBackupRecord | null;
}

export interface LocalBackupBackend {
  read(): Promise<LocalBackupSlots>;
  write(record: LocalBackupRecord, expected: Revision): Promise<void>;
  clear(expected: Revision, revision: string): Promise<void>;
}

type BackupStatus = 'idle' | 'saving' | 'saved' | 'failed' | 'conflict';
interface LocalBackupState {
  status: BackupStatus;
  error: string | null;
  lastSavedAt: string | null;
}

export const useLocalBackupStore = create<LocalBackupState>(() => ({
  status: 'idle', error: null, lastSavedAt: null,
}));

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Browser storage request failed'));
  });
}

class LocalBackupConflict extends Error {
  constructor(message = 'Another tab changed the browser backup. Your edits here are unsaved.') {
    super(message);
  }
}

function isCleared(current: LocalBackupSlots['current']): current is ClearedBackup {
  return Boolean(current && typeof current === 'object' && 'cleared' in current && current.cleared);
}

function revisionOf(current: LocalBackupSlots['current']): Revision {
  if (!current) return null;
  if (isCleared(current)) return current.revision;
  return current.revision ?? `legacy:${current.savedAt}`;
}

export function assertBackupRevision(current: LocalBackupSlots['current'], expected: Revision): void {
  if (revisionOf(current) !== expected) throw new LocalBackupConflict();
}

// IndexedDB serializes readwrite transactions across tabs. The comparison and
// both slot changes must be in the same transaction, including on deletion.
async function replaceBackup(next: LocalBackupRecord | ClearedBackup, expected: Revision): Promise<void> {
  const db = await openBrowserDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(LOCAL_BACKUP_STORE, 'readwrite');
    const store = tx.objectStore(LOCAL_BACKUP_STORE);
    const getCurrent = store.get(CURRENT_KEY);
    getCurrent.onsuccess = () => {
      try {
        const current: LocalBackupSlots['current'] = getCurrent.result ?? null;
        assertBackupRevision(current, expected);
        if (isCleared(next)) {
          store.delete(PREVIOUS_KEY);
        } else if (current && !isCleared(current) && validForRotation(current)) {
          // Never rotate a corrupt record over the last recoverable copy.
          store.put(current, PREVIOUS_KEY);
        }
        store.put(next, CURRENT_KEY);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('Local backup transaction was aborted'));
  });
}

const indexedDBBackend: LocalBackupBackend = {
  async read() {
    const db = await openBrowserDB();
    const tx = db.transaction(LOCAL_BACKUP_STORE, 'readonly');
    const store = tx.objectStore(LOCAL_BACKUP_STORE);
    const [current, previous] = await Promise.all([
      requestResult(store.get(CURRENT_KEY)),
      requestResult(store.get(PREVIOUS_KEY)),
    ]);
    return {
      current: (current as LocalBackupSlots['current']) ?? null,
      previous: (previous as LocalBackupRecord | undefined) ?? null,
    };
  },

  write: replaceBackup,
  clear: (expected, revision) => replaceBackup({ cleared: true, revision }, expected),
};

let backend: LocalBackupBackend = indexedDBBackend;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let unsubscribers: (() => void)[] = [];
let consentRequested = false;
let startGeneration = 0;
// Only a restore or a successful commit advances this tab's base. Reading the
// project list or downloading a backup must never authorize a later overwrite.
let baseRevision: Revision = null;
let pendingMutation = Promise.resolve();
// Changes before a debounce fires count too. Completing an older transaction
// cannot mark those unsaved edits as saved or authorize deleting their draft.
let editVersion = 0;

function commit(record: LocalBackupRecord | null): Promise<void> {
  // A second save from this tab must use the *committed* revision of the first.
  const mutation = pendingMutation.then(async () => {
    if (useLocalBackupStore.getState().status === 'conflict') throw new LocalBackupConflict();
    const revision = uuid();
    if (record) await backend.write({ ...record, revision }, baseRevision);
    else await backend.clear(baseRevision, revision);
    baseRevision = revision;
  });
  pendingMutation = mutation.catch(() => {});
  return mutation;
}

function parseProject(json: string): { projectName?: string; tree?: unknown } | null {
  try {
    if (json.length > MAX_PROJECT_JSON_CHARS) return null;
    return decodeProjectDocument(JSON.parse(json));
  } catch {
    return null;
  }
}

function validForRotation(record: LocalBackupRecord): boolean {
  // IndexedDB commits records atomically. App-generated records were built
  // from already-valid store state, while imported/legacy records receive the
  // full decoder before the marker is added. Restore still validates JSON, so
  // this marker only removes redundant validation during snapshot rotation.
  return record.validated === true || parseProject(record.json) !== null;
}

function legacyRecord(): LocalBackupRecord | null {
  try {
    const json = localStorage.getItem(LEGACY_STORAGE_KEY);
    return json && parseProject(json) ? { json, savedAt: new Date().toISOString(), validated: true } : null;
  } catch {
    return null;
  }
}

function failureMessage(error: unknown): string {
  const detail = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
    ? error.message
    : 'browser storage is unavailable';
  return `Local backup failed: ${detail}. Free browser storage or download the project now.`;
}

function reportFailure(error: unknown) {
  if (error instanceof LocalBackupConflict) {
    useLocalBackupStore.setState({ status: 'conflict', error: error.message });
  } else {
    useLocalBackupStore.setState({ status: 'failed', error: failureMessage(error) });
  }
}

function bestRecord({ current, previous }: LocalBackupSlots) {
  if (isCleared(current)) return { record: null, recovered: false };
  if (current && parseProject(current.json)) return { record: current, recovered: false };
  if (previous && parseProject(previous.json)) return { record: previous, recovered: true };
  return { record: null, recovered: false };
}

export function currentProjectJSON(checkpoints: ProjectCheckpoint[] = []): string {
  const model = useModelerStore.getState();
  const viewport = useViewportStore.getState();
  const configuration = useConfigurationStore.getState();
  // Construct once from immutable store references. The old path serialized
  // the complete project via toJSON(), parsed that string back into an object,
  // then serialized it a second time. Imported-mesh payloads made all three
  // simultaneous copies large enough to cause visible GC pauses.
  return JSON.stringify({
    version: 2,
    ...(checkpoints.length ? { checkpoints } : {}),
    projectName: model.projectName,
    tree: model.tree,
    parameters: configuration.baseParameters.length ? configuration.baseParameters : model.namedParameters,
    views: viewport.namedViews,
    measurements: viewport.pinnedMeasurements,
    units: {
      displayUnit: viewport.measurementUnit,
      decimalPrecision: viewport.measurementPrecision,
      fractionalDenominator: viewport.measurementFractionalDenominator,
    },
    components: useProjectComponentStore.getState().components,
    configurations: configuration.configurations,
    activeConfigurationId: configuration.activeId,
  });
}

export async function saveToLocal(details?: () => BackupDetails): Promise<boolean> {
  if (useLocalBackupStore.getState().status === 'conflict') return false;
  if (!hasConsent()) {
    if (consentRequested) return false;
    consentRequested = true;
    const granted = await ensureConsent('local');
    if (!granted) return false;
  }
  try {
    // Capture linkage and document together after any asynchronous consent.
    cancelScheduledSave();
    await writeBackup(undefined, details?.());
    return true;
  } catch {
    return false;
  }
}

async function readDraft() {
  try {
    const slots = await backend.read();
    const result = bestRecord(slots);
    if (result.record || isCleared(slots.current)) return { ...result, revision: revisionOf(slots.current) };
  } catch { /* A legacy copy may still be available without IndexedDB. */ }
  return { record: legacyRecord(), recovered: false, revision: undefined };
}

export async function readLocalBackupJSON(): Promise<string | null> {
  return (await readDraft()).record?.json ?? null;
}

function markRestored(record: LocalBackupRecord, recovered: boolean) {
  useLocalBackupStore.setState({
    status: 'saved',
    error: recovered ? 'Recovered the previous valid local backup.' : null,
    lastSavedAt: record.savedAt,
  });
}

/** Only explicitly opening the draft can adopt a new base in the editor. */
export async function openLocalBackup(apply: (json: string) => void): Promise<void> {
  const version = editVersion;
  // Drain earlier commits before reading. Do not let a queued stale write
  // borrow the revision of the document about to replace it.
  await pendingMutation;
  const { record, revision, recovered } = await readDraft();
  if (!record) throw new Error('This browser draft is no longer available');
  if (version !== editVersion) throw new Error('The project changed while opening the draft. Try again.');
  apply(record.json);
  if (revision !== undefined) {
    // Loading synchronously updates several stores. These are not new edits.
    cancelScheduledSave();
    editVersion++;
    baseRevision = revision;
    markRestored(record, recovered);
    // Opening the browser draft explicitly creates a local editing session.
    // Do not reattach its former cloud project on the next startup.
    if (record.cloud) await writeBackup(record.json);
  }
}

/** Remove only the draft that was uploaded, preserving any newer edits. */
export async function readLocalBackupForMove() {
  const version = editVersion;
  const { status } = useLocalBackupStore.getState();
  const canRemove = !debounceTimer && (status === 'saved' || status === 'idle');
  const { record, revision } = await readDraft();
  if (!record) return null;
  return {
    json: record.json,
    async removeIfUnchanged(): Promise<boolean> {
      if (!canRemove || version !== editVersion || revision !== baseRevision) return false;
      try {
        // The IndexedDB revision check also guards a concurrent cross-tab write.
        await deleteLocalBackup();
        return true;
      } catch {
        // The cloud copy already exists. deleteLocalBackup reports the cause.
        return false;
      }
    },
  };
}

function restoreProject(record: LocalBackupRecord) {
  const decoded = decodeProjectDocument(JSON.parse(record.json));
  const active = decoded.configurations.find((item) => item.id === decoded.activeConfigurationId);
  useModelerStore.getState().fromJSON(record.json);
  useModelerStore.getState().resetDocument(decoded.tree, decoded.projectName, parametersForConfiguration(decoded.parameters, active));
  useConfigurationStore.getState().reset(decoded.configurations, decoded.activeConfigurationId, decoded.parameters);
  return decoded;
}

export async function loadFromLocal({ canRestore = () => true, onRestored }: RestoreOptions = {}): Promise<boolean> {
  const generation = startGeneration;
  try {
    const slots = await backend.read();
    if (generation !== startGeneration) return false;
    let { record, recovered } = bestRecord(slots);
    baseRevision = revisionOf(slots.current);
    if (!record && !isCleared(slots.current)) {
      const legacy = legacyRecord();
      if (legacy) {
        await commit(legacy);
        localStorage.removeItem(LEGACY_STORAGE_KEY);
        if (generation !== startGeneration) return false;
        record = legacy;
      }
    }
    if (!record) {
      useLocalBackupStore.setState({ status: 'idle', error: null, lastSavedAt: null });
      return false;
    }
    if (!canRestore()) throw new LocalBackupConflict('A browser backup was found after you started editing. Your edits here are unsaved.');
    const body = restoreProject(record);
    markRestored(record, recovered);
    // A fallback slot is a recovery copy, never an automatic upload source.
    onRestored?.(body, recovered ? undefined : record.cloud);
    return true;
  } catch (error) {
    if (generation !== startGeneration) return false;
    // If migration storage fails, keep the legacy value for the next attempt.
    const legacy = canRestore() && !(error instanceof LocalBackupConflict) ? legacyRecord() : null;
    if (legacy) restoreProject(legacy);
    reportFailure(error);
    return legacy !== null;
  }
}

function cancelScheduledSave() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
}

export async function writeLocalBackupJSON(json: string): Promise<void> {
  if (!parseProject(json)) throw new Error('Local project data is invalid');
  cancelScheduledSave();
  await writeBackup(json);
}

async function writeBackup(json?: string, { checkpoints, cloud }: BackupDetails = {}): Promise<void> {
  if (useLocalBackupStore.getState().status === 'conflict') throw new LocalBackupConflict();
  const version = ++editVersion;
  const savedAt = new Date().toISOString();
  useLocalBackupStore.setState({ status: 'saving', error: null });
  try {
    let snapshot = json ?? currentProjectJSON(checkpoints);
    // Large historical meshes must not push an otherwise restorable draft
    // over the decoder limit. A verified cloud link can recover its ledger.
    if (!json && checkpoints?.length && snapshot.length > MAX_PROJECT_JSON_CHARS) snapshot = currentProjectJSON();
    if (snapshot.length > MAX_PROJECT_JSON_CHARS) throw new Error('Project exceeds the browser backup size limit');
    await commit({ json: snapshot, savedAt, validated: true, ...(cloud ? { cloud } : {}) });
    if (version === editVersion) {
      useLocalBackupStore.setState({ status: 'saved', error: null, lastSavedAt: savedAt });
    } else {
      useLocalBackupStore.setState({ lastSavedAt: savedAt });
    }
  } catch (error) {
    reportFailure(error);
    throw error;
  }
}

export async function deleteLocalBackup(): Promise<void> {
  editVersion++;
  cancelScheduledSave();
  try {
    await commit(null);
    try { localStorage.removeItem(LEGACY_STORAGE_KEY); } catch { /* legacy cleanup is best effort */ }
    useLocalBackupStore.setState({ status: 'idle', error: null, lastSavedAt: null });
  } catch (error) {
    reportFailure(error);
    throw error;
  }
}

export async function startLocalAutoSave(write: () => Promise<unknown> = saveToLocal, options: RestoreOptions = {}): Promise<void> {
  if (unsubscribers.length) return;
  const generation = ++startGeneration;
  // Subscribe before the asynchronous read. A fast edit during startup must
  // neither be replaced by a late restore nor disappear from the save queue.
  let restoring = true;
  let editedDuringRestore = false;
  const schedule = () => {
    editVersion++;
    if (restoring) {
      editedDuringRestore = true;
      return;
    }
    const { status } = useLocalBackupStore.getState();
    if (status === 'conflict') return;
    // Don't leave “Saved locally” on screen during a pending debounce.
    if (status === 'saved' && hasConsent()) useLocalBackupStore.setState({ status: 'saving' });
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void write();
    }, 1000);
  };
  const unsubModeler = useModelerStore.subscribe((state, previous) => {
    // Only fields serialized by toJSON should reset the backup timer. Worker
    // results, evaluating/error state and selection are transient; busy edits
    // used to postpone autosave and allocate a timer for every worker frame.
    if (
      state.tree !== previous.tree ||
      state.projectName !== previous.projectName ||
      state.namedParameters !== previous.namedParameters
    ) schedule();
  });
  const unsubViewport = useViewportStore.subscribe((state, previous) => {
    if (state.namedViews !== previous.namedViews || state.pinnedMeasurements !== previous.pinnedMeasurements ||
        state.measurementUnit !== previous.measurementUnit || state.measurementPrecision !== previous.measurementPrecision ||
        state.measurementFractionalDenominator !== previous.measurementFractionalDenominator) schedule();
  });
  const unsubComponents = useProjectComponentStore.subscribe(schedule);
  const unsubConfigurations = useConfigurationStore.subscribe(schedule);
  unsubscribers = [unsubModeler, unsubViewport, unsubComponents, unsubConfigurations];
  const restored = await loadFromLocal({
    ...options,
    canRestore: () => !editedDuringRestore && (options.canRestore?.() ?? true),
  });
  restoring = false;
  if (generation === startGeneration && !restored && editedDuringRestore) schedule();
}

export function stopLocalAutoSave() {
  startGeneration++;
  unsubscribers.forEach((unsubscribe) => unsubscribe());
  unsubscribers = [];
  cancelScheduledSave();
}

/** Test seam for deterministic quota, corruption, and migration coverage. */
export function setLocalBackupBackendForTests(replacement: LocalBackupBackend | null): void {
  backend = replacement ?? indexedDBBackend;
  consentRequested = false;
  baseRevision = null;
  editVersion = 0;
  pendingMutation = Promise.resolve();
  useLocalBackupStore.setState({ status: 'idle', error: null, lastSavedAt: null });
}
