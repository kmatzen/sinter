import { modelerChangeAffectsCloudDocument, viewportChangeAffectsCloudDocument } from './cloudDirtyInvalidation';
import { currentProjectJSON, saveToLocal, startLocalAutoSave, stopLocalAutoSave, type LocalCloudLink } from './localPersist';
import { downloadProjectFile, pickProjectFile, saveProjectFile, type ProjectFileLink } from '../storage/projectFiles';
import { useTreeUiStore } from './treeUiStore';
import { createLocalCopy } from '../storage/localCopies';
import { ensureConsent, hasConsent } from './consent';
import { create } from 'zustand';
import { useModelerStore } from './modelerStore';
import { useAuthStore, getCurrentProvider, getCurrentAccountId } from './authStore';
import { captureCanvasThumbnail } from '../utils/thumbnail';
import { StorageConflictError, getStorageProvider, buildShareUrl, type ProviderName, type ProjectFileBody, type ProjectCheckpoint } from '../storage';
import { getThumbnail, putThumbnail, deleteThumbnail, thumbnailCacheKey } from '../storage/thumbnailCache';
import { useChatStore } from './chatStore';
import { useModalStore } from './modalStore';
import { decodeProjectDocument, decodeTree, type DecodedProject } from '../types/documentDecoder';
import type { NamedParameter, SDFNodeUI } from '../types/operations';
import type { NamedProjectView } from '../types/view';
import { useViewportStore } from './viewportStore';
import { useProjectComponentStore } from './componentLibrary';
import type { ReusableComponent } from '../types/component';
import type { PinnedMeasurement } from '../types/measurement';
import { DEFAULT_UNIT_PREFERENCES, type UnitPreferences } from '../types/units';
import { useConfigurationStore } from './configurationStore';
import type { NamedConfiguration } from '../types/configuration';
import { parametersForConfiguration } from '../types/configuration';

const MAX_CHECKPOINTS = 10;
export type LiveCheckpoint = ProjectCheckpoint & { tree: SDFNodeUI | null };

interface ProjectState {
  /** The user's file handle belongs to this open document only. Never serialize it. */
  fileLink: ProjectFileLink | null;
  provider: ProviderName | null;
  cloudAccountId: string | null;
  verificationPending: boolean;
  projectId: string | null; // external ID at the provider
  /** Name last persisted at the provider (so we know whether to call rename). */
  remoteName: string;
  lastSavedHash: string;
  revision: string;
  generation: number;
  saving: boolean;
  saveError: string | null;
  saveConflict: boolean;
  /** App share URL (origin + /shared#...) when this project is shareable, else null. */
  shareUrl: string | null;
  checkpoints: LiveCheckpoint[];
  lastSavedTree: SDFNodeUI | null;
  lastSavedThumbnail: string | null;
  lastSavedParameters: NamedParameter[];
  lastSavedViews: NamedProjectView[];
  lastSavedMeasurements: PinnedMeasurement[];
  lastSavedConfigurations: NamedConfiguration[];
  lastSavedActiveConfigurationId: string | null;

  setProjectId: (id: string | null, provider?: ProviderName | null) => void;
  save: (destination?: 'cloud') => Promise<boolean>;
  loadProject: (provider: ProviderName, externalId: string, name: string, refreshRevision?: string, isActive?: () => boolean) => Promise<void>;
  loadLocalDocument: (name: string, tree: unknown, parameters?: NamedParameter[], views?: NamedProjectView[], measurements?: PinnedMeasurement[], units?: UnitPreferences, components?: ReusableComponent[], configurations?: NamedConfiguration[], activeConfigurationId?: string | null, checkpoints?: LiveCheckpoint[]) => void;
  createProject: () => void;
  toggleShare: () => Promise<void>;
  clearSaveError: () => void;
  reloadRemote: () => Promise<void>;
  saveAsCopy: () => Promise<boolean>;
  overwriteRemote: () => Promise<boolean>;
  createCheckpoint: (name: string) => Promise<boolean>;
  restoreCheckpoint: (id: string) => Promise<boolean>;
  deleteCheckpoint: (id: string) => Promise<boolean>;
}

function currentUnits(): UnitPreferences {
  const viewport = useViewportStore.getState();
  return { displayUnit: viewport.measurementUnit, decimalPrecision: viewport.measurementPrecision,
    fractionalDenominator: viewport.measurementFractionalDenominator };
}

function bodyHash(): string {
  const { tree, projectName, namedParameters } = useModelerStore.getState();
  const viewport = useViewportStore.getState();
  const configuration = useConfigurationStore.getState();
  return JSON.stringify({ tree, projectName, namedParameters, views: viewport.namedViews,
    measurements: viewport.pinnedMeasurements, units: currentUnits(), components: useProjectComponentStore.getState().components,
    configurations: configuration.configurations, activeConfigurationId: configuration.activeId });
}

function sameTree(a: SDFNodeUI | null, b: SDFNodeUI | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function appendCheckpoint(checkpoints: LiveCheckpoint[], checkpoint: LiveCheckpoint): LiveCheckpoint[] {
  return [...checkpoints, checkpoint].slice(-MAX_CHECKPOINTS);
}

function checkpoint(name: string, tree: SDFNodeUI | null, parameters: NamedParameter[], views: NamedProjectView[], measurements: PinnedMeasurement[], configurations = useConfigurationStore.getState().configurations, activeConfigurationId = useConfigurationStore.getState().activeId): LiveCheckpoint {
  return { id: crypto.randomUUID(), name, createdAt: new Date().toISOString(), tree, parameters, views, measurements,
    units: currentUnits(), configurations, activeConfigurationId };
}

function projectBody(tree: SDFNodeUI | null, thumbnail: string | null, checkpoints: LiveCheckpoint[], parameters: NamedParameter[], views: NamedProjectView[], measurements: PinnedMeasurement[], units = currentUnits(), configurations = useConfigurationStore.getState().configurations, activeConfigurationId = useConfigurationStore.getState().activeId): ProjectFileBody {
  return { version: 2, thumbnail, tree, checkpoints, parameters, views, measurements, units,
    components: useProjectComponentStore.getState().components, configurations,
    activeConfigurationId };
}

let nextGeneration = 1;

function accountKey(provider: ProviderName): string {
  const user = useAuthStore.getState().user;
  return `${provider}:${user?.id ?? user?.email ?? 'anonymous'}`;
}

function thumbnailKey(provider: ProviderName, externalId: string): string {
  return thumbnailCacheKey(provider, accountKey(provider), externalId);
}

function authIdentity(): string {
  return `${getCurrentProvider() ?? 'none'}:${getCurrentAccountId() ?? 'none'}`;
}

const unlinked = { cloudAccountId: null, verificationPending: false };
const conflictMessage = 'This cloud project changed elsewhere. Reload it or save your work as a copy.';
const wrongAccount = 'The signed-in account changed. Reopen this project from the original account.';

function sameAccount(state: ProjectState): boolean {
  return !state.cloudAccountId || (
    state.provider === getCurrentProvider() && state.cloudAccountId === getCurrentAccountId()
  );
}

function cloudWritable(state: ProjectState): boolean {
  return sameAccount(state) && !state.verificationPending && !state.saveConflict;
}

function cloudConversationKey(provider: ProviderName, externalId: string): string {
  return `cloud:${accountKey(provider)}:${externalId}`;
}

type CloudEditNotice = { provider: ProviderName; account: string; externalId: string; revision: string };
const editChannel = typeof window === 'undefined' || typeof window.BroadcastChannel === 'undefined'
  ? null : new window.BroadcastChannel('sinter-cloud-edits-v1');

function announceEdit(provider: ProviderName, externalId: string, revision: string): void {
  if (revision) editChannel?.postMessage({ provider, account: accountKey(provider), externalId, revision } satisfies CloudEditNotice);
}

export function isCloudDirty(): boolean {
  return bodyHash() !== useProjectStore.getState().lastSavedHash;
}

/** Persist an editable snapshot without changing the cloud revision or autosave slots. */
export async function saveLocalCopy(): Promise<boolean> {
  const { generation, saving } = useProjectStore.getState();
  if (saving) return false;
  // A local recovery copy does not resolve a concurrent cloud conflict.
  useProjectStore.setState(s => ({ saving: true, saveError: s.saveConflict ? s.saveError : null }));
  try {
    const json = currentProjectJSON(useProjectStore.getState().checkpoints);
    if (!await ensureConsent('local') || useProjectStore.getState().generation !== generation) return false;
    await createLocalCopy(json);
    if (useProjectStore.getState().generation !== generation) return false;
    if (json !== currentProjectJSON(useProjectStore.getState().checkpoints)) {
      useModalStore.getState().showToast('Local copy saved. Newer changes were kept open.');
      return false;
    }
    useModalStore.getState().showToast('Local copy saved in Projects');
    return true;
  } catch (error) {
    if (useProjectStore.getState().generation === generation) {
      const detail = error instanceof Error ? error.message : 'Browser storage is unavailable';
      const message = `Could not save local copy. ${detail}`;
      if (useProjectStore.getState().saveConflict) useModalStore.getState().showToast(message);
      else useProjectStore.setState({ saveError: message });
    }
    return false;
  } finally {
    if (useProjectStore.getState().generation === generation) useProjectStore.setState({ saving: false });
  }
}

// Compare persisted fields, ignoring selection and worker results. Avoid
// repeatedly serializing imported mesh payloads during a save or sign-in.
export function captureDraft() {
  const model = useModelerStore.getState();
  const viewport = useViewportStore.getState();
  const configuration = useConfigurationStore.getState();
  const components = useProjectComponentStore.getState().components;
  const { generation, checkpoints } = useProjectStore.getState();
  return () => useProjectStore.getState().generation === generation &&
    useProjectStore.getState().checkpoints === checkpoints &&
    !modelerChangeAffectsCloudDocument(useModelerStore.getState(), model) &&
    !viewportChangeAffectsCloudDocument(useViewportStore.getState(), viewport) &&
    useConfigurationStore.getState() === configuration &&
    useProjectComponentStore.getState().components === components;
}

function checkAppliedText() {
  if (useTreeUiStore.getState().textDraft) throw new Error('Apply or revert the text edit first.');
}

/** Decode before asking to discard anything. A file is data, never authority
 * to select a provider, account, or remote project. */
export async function openProjectFile(onOpened: () => void, isActive = () => true) {
  checkAppliedText();
  const { generation, fileLink } = useProjectStore.getState();
  const picked = await pickProjectFile();
  if (!picked || !isActive() || useProjectStore.getState().generation !== generation) return;
  const { document: data, link } = picked;
  const reopening = fileLink && link && (fileLink.handle === link.handle || await fileLink.handle.isSameEntry(link.handle));
  if (!isActive() || useProjectStore.getState().generation !== generation) return;
  checkAppliedText();
  requestDocumentReplacement(() => {
    const state = useProjectStore.getState();
    if (state.generation !== generation || !isActive()) return;
    // Save-before-open just updated the selected file. The picker read an
    // older version, so keep the newer editor state and the new revision.
    if (reopening && state.fileLink !== fileLink) {
      onOpened();
      return;
    }
    state.loadLocalDocument(data.projectName, data.tree, data.parameters, data.views, data.measurements,
      data.units, data.components, data.configurations, data.activeConfigurationId, data.checkpoints);
    useProjectStore.setState({ fileLink: link });
    onOpened();
    useModalStore.getState().showToast(link ? `Opened ${link.handle.name}` : 'Opened as a browser draft');
  });
}

export function downloadDocument() {
  try {
    checkAppliedText();
    downloadProjectFile(useModelerStore.getState().projectName, currentProjectJSON(useProjectStore.getState().checkpoints));
    useModalStore.getState().showToast('Project download started');
  } catch (error) {
    useModalStore.getState().showToast(error instanceof Error ? error.message : 'Download failed');
  }
}

/** File writes always require a user action. A cloud project can export a
 * file without changing its sync destination or clearing an existing conflict. */
export async function saveFile(saveAs = true): Promise<boolean> {
  const { generation, saving, fileLink, projectId, checkpoints } = useProjectStore.getState();
  if (saving || (!saveAs && !fileLink)) return false;
  const sameDocument = () => useProjectStore.getState().generation === generation;
  const name = useModelerStore.getState().projectName;
  useProjectStore.setState({ saving: true, ...(!projectId && { saveError: null }) });
  try {
    checkAppliedText();
    const hash = bodyHash();
    const unchanged = captureDraft();
    const canWrite = () => unchanged() && !useTreeUiStore.getState().textDraft;
    const result = await saveProjectFile(name, currentProjectJSON(checkpoints), saveAs ? undefined : fileLink ?? undefined, canWrite);
    if (!sameDocument()) return false;
    const changed = !canWrite();
    if (result?.kind === 'saved' && !projectId) {
      useProjectStore.setState({ fileLink: result.link, lastSavedHash: hash });
    }
    if (changed) useModalStore.getState().showToast('Newer changes are still open. Save again to include them.');
    else if (result) useModalStore.getState().showToast(result.kind === 'download'
      ? 'Project download started' : `Saved ${result.link.handle.name}`);
    return !changed && result?.kind === 'saved';
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not save the project file.';
    if (sameDocument()) {
      if (projectId) useModalStore.getState().showToast(message);
      else useProjectStore.setState({ saveError: message });
    }
    return false;
  } finally {
    if (sameDocument()) useProjectStore.setState({ saving: false });
  }
}

export function requestDocumentReplacement(replace: () => void | Promise<void>): void {
  if (useTreeUiStore.getState().textDraft) {
    useModalStore.getState().showToast('Apply or revert the text edit first.');
    return;
  }
  if (!isCloudDirty()) {
    void replace();
    return;
  }
  const file = useProjectStore.getState().fileLink;
  const guest = !file && !getCurrentProvider() && !useProjectStore.getState().provider;
  useModalStore.getState().showConfirm(
    file ? `Save changes to “${file.handle.name}” before replacing this project?` : guest
      ? 'Keep an editable copy in this browser before replacing the current draft? Discard replaces the draft without making a copy.'
      : 'This project has changes that have not been saved to cloud. Save them before replacing the document?',
    () => { void replace(); },
    {
      confirmLabel: 'Discard',
      secondaryLabel: file ? 'Save file' : guest ? 'Keep a local copy' : 'Save',
      onSecondary: async () => {
        const state = useProjectStore.getState();
        const saved = guest ? await saveLocalCopy() : await state.save();
        if (useProjectStore.getState().generation !== state.generation) return;
        if (saved && (guest || !isCloudDirty())) void replace();
        else if (!guest && !file) useModalStore.getState().showToast(saved
          ? 'Newer changes were kept open.'
          : 'Save failed. The current project was kept open.');
      },
    },
  );
}

export const useProjectStore = create<ProjectState>((set, get) => ({
  fileLink: null,
  ...unlinked,
  provider: null,
  projectId: null,
  remoteName: '',
  lastSavedHash: bodyHash(),
  revision: '',
  generation: nextGeneration,
  saving: false,
  saveError: null,
  saveConflict: false,
  shareUrl: null,
  checkpoints: [],
  lastSavedTree: null,
  lastSavedThumbnail: null,
  lastSavedParameters: [],
  lastSavedViews: [],
  lastSavedMeasurements: [],
  lastSavedConfigurations: [],
  lastSavedActiveConfigurationId: null,

  setProjectId: (id, provider) => set({
    ...unlinked, fileLink: null, projectId: id, provider: provider ?? null, revision: '', generation: ++nextGeneration,
    checkpoints: [], lastSavedTree: null, lastSavedThumbnail: null, lastSavedParameters: [], lastSavedViews: [], lastSavedMeasurements: [], lastSavedConfigurations: [], lastSavedActiveConfigurationId: null,
  }),

  clearSaveError: () => set({ saveError: null }),

  save: async (destination) => {
    const { saving, projectId, provider, remoteName, revision, generation, checkpoints, lastSavedTree, lastSavedParameters, lastSavedViews, lastSavedMeasurements, lastSavedConfigurations, lastSavedActiveConfigurationId } = get();
    if (saving) return false;
    if (get().fileLink && destination !== 'cloud') return saveFile(false);
    if (!provider && !getCurrentProvider()) return destination === 'cloud' ? false : saveLocalCopy();
    if (!sameAccount(get()) || (destination === 'cloud' && (!getCurrentProvider() || !getCurrentAccountId()))) {
      set({ saveError: wrongAccount });
      return false;
    }
    if (get().saveConflict) {
      set({ saveError: get().saveError ?? conflictMessage });
      return false;
    }
    if (get().verificationPending) {
      if (!await verifyCloudLink() || get().generation !== generation) return false;
      return get().save(destination);
    }

    const hash = bodyHash();
    if (hash === get().lastSavedHash && projectId) return true;

    set({ saving: true, saveError: null, saveConflict: false });
    const identity = authIdentity();
    try {
      const { projectName, tree, namedParameters } = useModelerStore.getState();
      const persistedParameters = useConfigurationStore.getState().baseParameters.length ? useConfigurationStore.getState().baseParameters : namedParameters;
      const views = useViewportStore.getState().namedViews;
      const measurements = useViewportStore.getState().pinnedMeasurements;
      const thumbnail = captureCanvasThumbnail();
      const savedAt = new Date().toISOString();
      const definitionsChanged = JSON.stringify(lastSavedParameters) !== JSON.stringify(persistedParameters);
      const viewsChanged = JSON.stringify(lastSavedViews) !== JSON.stringify(views);
      const measurementsChanged = JSON.stringify(lastSavedMeasurements) !== JSON.stringify(measurements);
      const currentConfiguration = useConfigurationStore.getState();
      const configurationsChanged = JSON.stringify(lastSavedConfigurations) !== JSON.stringify(currentConfiguration.configurations) || lastSavedActiveConfigurationId !== currentConfiguration.activeId;
      const nextCheckpoints = projectId && (!sameTree(lastSavedTree, tree) || definitionsChanged || viewsChanged || measurementsChanged || configurationsChanged)
        ? appendCheckpoint(checkpoints, checkpoint(`Autosave ${savedAt}`, lastSavedTree, lastSavedParameters, lastSavedViews, lastSavedMeasurements, lastSavedConfigurations, lastSavedActiveConfigurationId))
        : checkpoints;
      const body = projectBody(tree, thumbnail, nextCheckpoints, persistedParameters, views, measurements);

      const activeProvider = provider ?? getCurrentProvider();
      if (!activeProvider) throw new Error('Sign in to save to cloud');
      const accessToken = await useAuthStore.getState().getAccessToken();
      if (get().generation !== generation || authIdentity() !== identity || !cloudWritable(get())) return false;
      const storage = getStorageProvider(activeProvider);

      let externalId = projectId;
      let savedRevision = revision;
      if (externalId) {
        const updated = await storage.update(accessToken, externalId, body, savedRevision);
        savedRevision = updated?.revision ?? savedRevision;
        // The content write is already committed remotely. Preserve its new
        // revision before attempting metadata so a failed rename can retry
        // against our own latest write instead of reporting a false conflict.
        if (get().generation !== generation || authIdentity() !== identity) return false;
        set({ revision: savedRevision, checkpoints: nextCheckpoints, lastSavedTree: tree, lastSavedThumbnail: thumbnail, lastSavedParameters: persistedParameters, lastSavedViews: views, lastSavedMeasurements: measurements, lastSavedConfigurations: currentConfiguration.configurations, lastSavedActiveConfigurationId: currentConfiguration.activeId });
        if (projectName !== remoteName) {
          const renamed = await storage.rename(accessToken, externalId, projectName, savedRevision);
          savedRevision = renamed?.revision ?? savedRevision;
        }
      } else {
        const result = await storage.create(accessToken, projectName, body);
        externalId = result.externalId;
        savedRevision = result.revision ?? '';
      }

      // Opening/creating another document or changing accounts invalidates
      // every completion from this operation. The remote copy may exist, but
      // it must never attach its identity or clean state to a different tree.
      if (get().generation !== generation || authIdentity() !== identity) return false;

      const wasNew = !projectId;
      set({
        fileLink: null,
        provider: activeProvider, cloudAccountId: getCurrentAccountId(), verificationPending: false,
        projectId: externalId,
        remoteName: projectName,
        lastSavedHash: hash,
        revision: savedRevision,
        checkpoints: nextCheckpoints,
        lastSavedTree: tree,
        lastSavedThumbnail: thumbnail,
        lastSavedParameters: persistedParameters,
        lastSavedViews: views,
        lastSavedMeasurements: measurements,
        lastSavedConfigurations: currentConfiguration.configurations,
        lastSavedActiveConfigurationId: currentConfiguration.activeId,
        saveConflict: false,
      });
      if (wasNew) useChatStore.getState().bindConversation(cloudConversationKey(activeProvider, externalId));
      announceEdit(activeProvider, externalId, savedRevision);
      await persistCloudBinding();
      // This is a disposable local cache, not part of the cloud transaction.
      // Failing to cache a preview must never turn a committed provider write
      // into a failed save or hide a newly created remote project identity.
      if (thumbnail) {
        try { await putThumbnail(thumbnailKey(activeProvider, externalId), thumbnail); }
        catch (error) { console.warn('Thumbnail cache write failed:', error); }
      }
      return true;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Save failed';
      console.error('Save failed:', err);
      if (get().generation === generation) set({
        saveError: message,
        saveConflict: err instanceof StorageConflictError ||
          (err instanceof Error && err.name === 'StorageConflictError'),
      });
      return false;
    } finally {
      if (get().generation === generation) set({ saving: false });
    }
  },

  reloadRemote: async () => {
    const { provider, projectId, remoteName } = get();
    if (!provider || !projectId || !sameAccount(get())) return;
    try {
      await get().loadProject(provider, projectId, remoteName);
    } catch {
      if (get().projectId === projectId && get().provider === provider) {
        set({ saveError: 'Cloud reload failed. Your changes are still open. Try again or save a copy.' });
      }
    }
  },

  saveAsCopy: async () => {
    if (!sameAccount(get())) return false;
    set({
      ...unlinked,
      projectId: null, remoteName: '', revision: '', shareUrl: null,
      generation: ++nextGeneration, saving: false, saveError: null, saveConflict: false,
    });
    return get().save();
  },

  overwriteRemote: async () => {
    if (get().verificationPending || !sameAccount(get())) return false;
    // Clearing the hash bypasses the clean-document fast path: overwrite is an
    // explicit user choice even when their local bytes have not changed.
    set({ revision: '', lastSavedHash: '', saveError: null, saveConflict: false });
    return get().save();
  },

  loadProject: async (provider, externalId, name, refreshRevision, isActive = () => true) => {
    useChatStore.getState().stopGeneration();
    const generation = ++nextGeneration;
    set({ generation, saving: false });
    const unchanged = captureDraft();
    const original = get();
    const identity = authIdentity();
    const accessToken = await useAuthStore.getState().getAccessToken();
    const storage = getStorageProvider(provider);
    const remote = await storage.read(accessToken, externalId);
    const body = decodeProjectDocument(remote, name || 'Untitled');

    let shareUrl: string | null = null;
    try {
      if (provider === 'github') {
        // Gists are always URL-accessible; share URL exists by definition.
        shareUrl = buildShareUrl(provider, externalId);
      } else if (await storage.isPublic(accessToken, externalId)) {
        shareUrl = buildShareUrl(provider, externalId);
      }
    } catch { /* sharing state best-effort */ }

    if (get().generation !== generation || authIdentity() !== identity || !isActive()) return;

    // The user can continue editing while a provider responds. Opening a
    // project only authorizes replacement of the document they saw then.
    if (!refreshRevision && (!unchanged() || useTreeUiStore.getState().textDraft || get().saving ||
        original.fileLink !== get().fileLink || original.projectId !== get().projectId || original.revision !== get().revision)) {
      throw new Error('The current project changed while opening. Your edits were kept.');
    }
    if (refreshRevision && (get().revision !== refreshRevision || get().saving || isCloudDirty())) {
      set({ saveConflict: true, saveError: 'Local edits arrived during refresh. Reload or save a copy.' });
      return;
    }
    const activeConfiguration = body.configurations.find((item) => item.id === body.activeConfigurationId);
    useModelerStore.getState().resetDocument(body.tree, name || 'Untitled', parametersForConfiguration(body.parameters, activeConfiguration));
    useConfigurationStore.getState().reset(body.configurations, body.activeConfigurationId, body.parameters);
    useProjectComponentStore.getState().replace(body.components);
    useViewportStore.getState().setNamedViews(body.views);
    useViewportStore.getState().setPinnedMeasurements(body.measurements);
    useViewportStore.getState().setUnitPreferences(body.units);
    useViewportStore.getState().resetMeasurementSession();
    useChatStore.getState().switchConversation(cloudConversationKey(provider, externalId));

    set({
      fileLink: null, saveError: null, saveConflict: false,
      provider, cloudAccountId: getCurrentAccountId(), verificationPending: false,
      projectId: externalId,
      remoteName: name,
      lastSavedHash: bodyHash(),
      revision: remote.revision ?? '',
      shareUrl,
      checkpoints: body.checkpoints,
      lastSavedTree: body.tree,
      lastSavedThumbnail: body.thumbnail,
      lastSavedParameters: body.parameters,
      lastSavedViews: body.views,
      lastSavedMeasurements: body.measurements,
      lastSavedConfigurations: body.configurations,
      lastSavedActiveConfigurationId: body.activeConfigurationId,
    });
    await persistCloudBinding();
    if (body.thumbnail) void putThumbnail(thumbnailKey(provider, externalId), body.thumbnail);
  },

  createProject: () => {
    const generation = ++nextGeneration;
    useModelerStore.getState().resetDocument(null, 'Untitled');
    useConfigurationStore.getState().reset([], null, []);
    useProjectComponentStore.getState().replace([]);
    useViewportStore.getState().setNamedViews([]);
    useViewportStore.getState().setPinnedMeasurements([]);
    useViewportStore.getState().setUnitPreferences(DEFAULT_UNIT_PREFERENCES);
    useViewportStore.getState().resetMeasurementSession();
    useChatStore.getState().switchConversation(`draft:${crypto.randomUUID()}`);
    set({
      ...unlinked,
      fileLink: null,
      projectId: null,
      provider: null,
      remoteName: '',
      lastSavedHash: bodyHash(),
      shareUrl: null,
      saveError: null,
      saveConflict: false,
      revision: '',
      generation,
      saving: false,
      checkpoints: [],
      lastSavedTree: null,
      lastSavedThumbnail: null,
      lastSavedParameters: [],
      lastSavedViews: [],
      lastSavedMeasurements: [],
      lastSavedConfigurations: [],
      lastSavedActiveConfigurationId: null,
    });
  },

  loadLocalDocument: (name, tree, parameters = [], views = [], measurements = [], units = DEFAULT_UNIT_PREFERENCES, components = [], configurations = [], activeConfigurationId = null, checkpoints = []) => {
    const generation = ++nextGeneration;
    const modeler = useModelerStore.getState();
    const activeConfiguration = configurations.find((item) => item.id === activeConfigurationId);
    modeler.resetDocument(decodeTree(tree, { legacy: true, repairMissingIds: true }), name || 'Untitled', parametersForConfiguration(parameters, activeConfiguration));
    useConfigurationStore.getState().reset(configurations, activeConfigurationId, parameters);
    useProjectComponentStore.getState().replace(components);
    useViewportStore.getState().setNamedViews(views);
    useViewportStore.getState().setPinnedMeasurements(measurements);
    useViewportStore.getState().setUnitPreferences(units);
    useViewportStore.getState().resetMeasurementSession();
    useChatStore.getState().switchConversation('browser:default');
    set({
      ...unlinked,
      fileLink: null,
      projectId: null,
      provider: null,
      remoteName: '',
      lastSavedHash: bodyHash(),
      shareUrl: null,
      saveError: null,
      saveConflict: false,
      revision: '',
      generation,
      saving: false,
      checkpoints,
      lastSavedTree: null,
      lastSavedThumbnail: null,
      lastSavedParameters: [],
      lastSavedViews: [],
      lastSavedMeasurements: [],
      lastSavedConfigurations: [],
      lastSavedActiveConfigurationId: null,
    });
  },

  createCheckpoint: async (name) => {
    const cleanName = name.trim().slice(0, 256);
    const { projectId, provider, revision, generation, saving, checkpoints, lastSavedTree, lastSavedParameters, lastSavedViews, lastSavedMeasurements, lastSavedConfigurations, lastSavedActiveConfigurationId } = get();
    if (!cleanName || !projectId || !provider || saving) return false;
    if (!cloudWritable(get())) return false;
    set({ saving: true, saveError: null, saveConflict: false });
    const identity = authIdentity();
    try {
      const hash = bodyHash();
      const { tree, namedParameters } = useModelerStore.getState();
      const views = useViewportStore.getState().namedViews;
      const measurements = useViewportStore.getState().pinnedMeasurements;
      const configuration = useConfigurationStore.getState();
      const persistedParameters = configuration.baseParameters.length ? configuration.baseParameters : namedParameters;
      const definitionsChanged = JSON.stringify(lastSavedParameters) !== JSON.stringify(persistedParameters);
      const viewsChanged = JSON.stringify(lastSavedViews) !== JSON.stringify(views);
      const measurementsChanged = JSON.stringify(lastSavedMeasurements) !== JSON.stringify(measurements);
      const configurationsChanged = JSON.stringify(lastSavedConfigurations) !== JSON.stringify(configuration.configurations) || lastSavedActiveConfigurationId !== configuration.activeId;
      const withPrevious = !sameTree(lastSavedTree, tree) || definitionsChanged || viewsChanged || measurementsChanged || configurationsChanged
        ? appendCheckpoint(checkpoints, checkpoint('Before named version', lastSavedTree, lastSavedParameters, lastSavedViews, lastSavedMeasurements, lastSavedConfigurations, lastSavedActiveConfigurationId))
        : checkpoints;
      const nextCheckpoints = appendCheckpoint(withPrevious, checkpoint(cleanName, tree, persistedParameters, views, measurements));
      const thumbnail = captureCanvasThumbnail();
      const accessToken = await useAuthStore.getState().getAccessToken();
      if (get().generation !== generation || authIdentity() !== identity || !cloudWritable(get())) return false;
      const result = await getStorageProvider(provider).update(accessToken, projectId, projectBody(tree, thumbnail, nextCheckpoints, persistedParameters, views, measurements), revision);
      if (get().generation !== generation || authIdentity() !== identity) return false;
      set({
        checkpoints: nextCheckpoints, lastSavedTree: tree, lastSavedThumbnail: thumbnail, lastSavedParameters: persistedParameters, lastSavedViews: views, lastSavedMeasurements: measurements, lastSavedConfigurations: configuration.configurations, lastSavedActiveConfigurationId: configuration.activeId, revision: result?.revision ?? revision,
        lastSavedHash: hash, saveError: null, saveConflict: false,
      });
      announceEdit(provider, projectId, result?.revision ?? revision);
      await persistCloudBinding();
      return true;
    } catch (err: unknown) {
      if (get().generation === generation) set({
        saveError: err instanceof Error ? err.message : 'Checkpoint failed',
        saveConflict: err instanceof StorageConflictError || (err instanceof Error && err.name === 'StorageConflictError'),
      });
      return false;
    } finally {
      if (get().generation === generation) set({ saving: false });
    }
  },

  restoreCheckpoint: async (id) => {
    const { projectId, provider, revision, generation, saving, checkpoints } = get();
    const target = checkpoints.find((item) => item.id === id);
    if (!target || !projectId || !provider || saving) return false;
    if (!cloudWritable(get())) return false;
    set({ saving: true, saveError: null, saveConflict: false });
    const identity = authIdentity();
    try {
      const modeler = useModelerStore.getState();
      const currentViews = useViewportStore.getState().namedViews;
      const currentMeasurements = useViewportStore.getState().pinnedMeasurements;
      const currentConfiguration = useConfigurationStore.getState();
      const recoveryParameters = currentConfiguration.baseParameters.length ? currentConfiguration.baseParameters : modeler.namedParameters;
      const recovery = checkpoint(`Before restoring ${target.name}`, modeler.tree, recoveryParameters, currentViews, currentMeasurements);
      const nextCheckpoints = appendCheckpoint(checkpoints, recovery);
      const accessToken = await useAuthStore.getState().getAccessToken();
      if (get().generation !== generation || authIdentity() !== identity || !cloudWritable(get())) return false;
      const targetParameters = target.parameters ?? [];
      // Old v2 checkpoints predate view snapshots. Preserve the current set for
      // those files instead of inventing an empty historical state.
      const targetViews = target.views ?? currentViews;
      const targetMeasurements = target.measurements ?? currentMeasurements;
      const targetUnits = target.units ?? currentUnits();
      const targetConfigurations = target.configurations ?? currentConfiguration.configurations;
      const targetActiveConfigurationId = target.configurations ? target.activeConfigurationId ?? null : currentConfiguration.activeId;
      const result = await getStorageProvider(provider).update(accessToken, projectId, projectBody(target.tree, null, nextCheckpoints, targetParameters, targetViews, targetMeasurements, targetUnits, targetConfigurations, targetActiveConfigurationId), revision);
      if (get().generation !== generation || authIdentity() !== identity) return false;
      modeler.resetDocument(target.tree, modeler.projectName, parametersForConfiguration(targetParameters, targetConfigurations.find((item) => item.id === targetActiveConfigurationId)));
      useConfigurationStore.getState().reset(targetConfigurations, targetActiveConfigurationId, targetParameters);
      useViewportStore.getState().setNamedViews(targetViews);
      useViewportStore.getState().setPinnedMeasurements(targetMeasurements);
      useViewportStore.getState().setUnitPreferences(targetUnits);
      useViewportStore.getState().resetMeasurementSession();
      set({
        checkpoints: nextCheckpoints, lastSavedTree: target.tree, lastSavedThumbnail: null, lastSavedParameters: targetParameters, lastSavedViews: targetViews, lastSavedMeasurements: targetMeasurements, lastSavedConfigurations: targetConfigurations, lastSavedActiveConfigurationId: targetActiveConfigurationId, revision: result?.revision ?? revision,
        lastSavedHash: bodyHash(), saveError: null, saveConflict: false,
      });
      announceEdit(provider, projectId, result?.revision ?? revision);
      await persistCloudBinding();
      return true;
    } catch (err: unknown) {
      if (get().generation === generation) set({
        saveError: err instanceof Error ? err.message : 'Restore failed',
        saveConflict: err instanceof StorageConflictError || (err instanceof Error && err.name === 'StorageConflictError'),
      });
      return false;
    } finally {
      if (get().generation === generation) set({ saving: false });
    }
  },

  deleteCheckpoint: async (id) => {
    const { projectId, provider, revision, generation, saving, checkpoints, lastSavedTree, lastSavedThumbnail, lastSavedParameters, lastSavedViews, lastSavedMeasurements, lastSavedConfigurations, lastSavedActiveConfigurationId } = get();
    if (!projectId || !provider || saving || !checkpoints.some((item) => item.id === id)) return false;
    if (!cloudWritable(get())) return false;
    set({ saving: true, saveError: null, saveConflict: false });
    const identity = authIdentity();
    try {
      const nextCheckpoints = checkpoints.filter((item) => item.id !== id);
      const accessToken = await useAuthStore.getState().getAccessToken();
      if (get().generation !== generation || authIdentity() !== identity || !cloudWritable(get())) return false;
      const result = await getStorageProvider(provider).update(accessToken, projectId, projectBody(lastSavedTree, lastSavedThumbnail, nextCheckpoints, lastSavedParameters, lastSavedViews, lastSavedMeasurements, currentUnits(), lastSavedConfigurations, lastSavedActiveConfigurationId), revision);
      if (get().generation !== generation || authIdentity() !== identity) return false;
      set({
        checkpoints: nextCheckpoints, revision: result?.revision ?? revision,
        saveError: null, saveConflict: false,
      });
      announceEdit(provider, projectId, result?.revision ?? revision);
      await persistCloudBinding();
      return true;
    } catch (err: unknown) {
      if (get().generation === generation) set({
        saveError: err instanceof Error ? err.message : 'Checkpoint deletion failed',
        saveConflict: err instanceof StorageConflictError || (err instanceof Error && err.name === 'StorageConflictError'),
      });
      return false;
    } finally {
      if (get().generation === generation) set({ saving: false });
    }
  },

  toggleShare: async () => {
    const { projectId, provider, shareUrl } = get();
    if (!projectId || !provider || !cloudWritable(get())) return;
    const accessToken = await useAuthStore.getState().getAccessToken();
    const storage = getStorageProvider(provider);
    if (provider === 'google') {
      const makePublic = !shareUrl;
      await storage.setPublic(accessToken, projectId, makePublic);
      set({ shareUrl: makePublic ? buildShareUrl(provider, projectId) : null });
    } else {
      // Secret gists remain URL-accessible. Never clear the UI and imply that
      // an old URL stopped working; deleting the gist is the revocation path.
      if (!shareUrl) set({ shareUrl: buildShareUrl(provider, projectId) });
    }
  },
}));

if (editChannel) {
  editChannel.onmessage = (event: MessageEvent<CloudEditNotice>) => {
    const notice = event.data;
    const state = useProjectStore.getState();
    if (!notice || notice.account !== accountKey(notice.provider)) return;
    if (state.provider === notice.provider && state.projectId === notice.externalId &&
        state.revision && notice.revision !== state.revision) {
      if (!state.saving && !state.saveConflict && !isCloudDirty()) {
        void state.loadProject(notice.provider, notice.externalId, state.remoteName, state.revision).catch(() => {
          const current = useProjectStore.getState();
          if (current.projectId === notice.externalId && current.provider === notice.provider &&
              current.revision === state.revision && notice.account === accountKey(notice.provider)) {
            useProjectStore.setState({ saveConflict: true, saveError: 'Remote refresh failed. Reload or save a copy.' });
          }
        });
        return;
      }
      useProjectStore.setState({
        saveConflict: true,
        saveError: 'This project was saved in another tab. Reload it or save your work as a copy.',
      });
    }
  };
}

export async function deleteCloudProject(provider: ProviderName, externalId: string, expectedRevision?: string): Promise<void> {
  const accessToken = await useAuthStore.getState().getAccessToken();
  const storage = getStorageProvider(provider);
  await storage.delete(accessToken, externalId, expectedRevision);
  await deleteThumbnail(thumbnailKey(provider, externalId));
  const active = useProjectStore.getState();
  if (active.provider === provider && active.projectId === externalId) {
    useProjectStore.setState({
      ...unlinked, provider: null, projectId: null, remoteName: '', revision: '', shareUrl: null,
      lastSavedHash: '', saving: false, saveError: null, saveConflict: false, generation: ++nextGeneration,
      checkpoints: [], lastSavedTree: null,
      lastSavedThumbnail: null, lastSavedParameters: [], lastSavedViews: [], lastSavedMeasurements: [],
    });
    if (active.cloudAccountId && hasConsent()) await persistDocument();
  }
}

export async function loadThumbnail(provider: ProviderName, externalId: string): Promise<string | null> {
  return getThumbnail(thumbnailKey(provider, externalId));
}

// A backup is already a complete editable project. A provider read can
// validate its parent revision and rebuild history, never replace that tree.
function restoreBinding(body: DecodedProject, cloud?: LocalCloudLink) {
  const link = cloud && (cloud.provider === 'google' || cloud.provider === 'github') &&
    cloud.provider === getCurrentProvider() && cloud.accountId && cloud.accountId === getCurrentAccountId() &&
    typeof cloud.projectId === 'string' && /^[a-zA-Z0-9_-]{1,512}$/.test(cloud.projectId) &&
    typeof cloud.revision === 'string' && cloud.revision.trim() &&
    typeof cloud.remoteName === 'string' && typeof cloud.dirty === 'boolean' ? cloud : null;
  useProjectStore.setState({
    ...useProjectStore.getInitialState(),
    generation: ++nextGeneration,
    fileLink: null,
    checkpoints: body.checkpoints,
    provider: link?.provider ?? null,
    cloudAccountId: link?.accountId ?? null,
    projectId: link?.projectId ?? null,
    remoteName: link?.remoteName ?? '',
    revision: link?.revision ?? '',
    verificationPending: !!link,
    lastSavedHash: link && !link.dirty ? bodyHash() : '',
  });
  if (link) {
    useChatStore.getState().switchConversation(cloudConversationKey(link.provider, link.projectId));
    void verifyCloudLink();
  }
}

let verifying: { generation: number; result: Promise<boolean> } | null = null;

function verifyCloudLink(): Promise<boolean> {
  const state = useProjectStore.getState();
  if (verifying?.generation === state.generation) return verifying.result;
  const result = checkCloudRevision(state).finally(() => {
    if (verifying?.result === result) verifying = null;
  });
  verifying = { generation: state.generation, result };
  return result;
}

async function checkCloudRevision(state: ProjectState): Promise<boolean> {
  const { provider, projectId, revision, generation } = state;
  if (!provider || !projectId || !revision || !sameAccount(state)) return false;
  const stillCurrent = () => {
    const current = useProjectStore.getState();
    return current.generation === generation && current.verificationPending && !current.saveConflict &&
      current.revision === revision && sameAccount(current);
  };
  try {
    if (navigator.onLine === false) throw new Error('Offline');
    const token = await useAuthStore.getState().getAccessToken();
    if (!stillCurrent()) return false;
    const storage = getStorageProvider(provider);
    const remote = await storage.read(token, projectId);
    if (!stillCurrent()) return false;
    if (!remote.revision) throw new Error('Cloud revision unavailable');
    if (remote.revision !== revision) {
      useProjectStore.setState({ verificationPending: false, saveConflict: true, saveError: conflictMessage });
      return false;
    }
    const body = decodeProjectDocument(remote, state.remoteName);
    let shared = provider === 'github';
    if (!shared) {
      try { shared = await storage.isPublic(token, projectId); } catch { /* Sharing state is best effort. */ }
    }
    if (!stillCurrent()) return false;
    useProjectStore.setState({
      verificationPending: false, saveError: null,
      shareUrl: shared ? buildShareUrl(provider, projectId) : null,
      checkpoints: body.checkpoints,
      lastSavedTree: body.tree,
      lastSavedThumbnail: body.thumbnail,
      lastSavedParameters: body.parameters,
      lastSavedViews: body.views,
      lastSavedMeasurements: body.measurements,
      lastSavedConfigurations: body.configurations,
      lastSavedActiveConfigurationId: body.activeConfigurationId,
    });
    return true;
  } catch {
    if (stillCurrent()) useProjectStore.setState({
      saveError: 'Cloud sync paused. Your edits are still here. Save to retry when online.',
    });
    return false;
  }
}

async function persistCloudBinding() {
  // A provider commit changes the revision even when no model field changed.
  // Never prompt mid-save or make a provider commit depend on local storage.
  if (hasConsent() && useProjectStore.getState().cloudAccountId) await persistDocument();
}

// Autosave never creates a cloud project or overwrites a conflicting revision.
// The dirty document is the queue. Re-check its identity after every local write.
let autoSaveInterval: ReturnType<typeof setInterval> | null = null;
let savedLocally: { generation: number; hash: string; identity: string } | null = null;

export async function persistDocument() {
  let snapshot: typeof savedLocally = null;
  const local = await saveToLocal(() => {
    const state = useProjectStore.getState();
    const { provider, projectId, revision, remoteName, cloudAccountId, checkpoints, generation } = state;
    if (!projectId) return { checkpoints };
    // Capture the exact document committed after consent. syncDocument checks
    // the generation, hash and account before reusing this local write.
    const hash = bodyHash();
    snapshot = { generation, hash, identity: authIdentity() };
    const cloud = provider && revision && cloudAccountId && sameAccount(state)
      ? { provider, projectId, revision, remoteName, accountId: cloudAccountId, dirty: hash !== state.lastSavedHash }
      : undefined;
    return { cloud, checkpoints };
  });
  if (local) savedLocally = snapshot;
  return local;
}

export async function syncDocument() {
  const state = useProjectStore.getState();
  if (!state.projectId || state.saving || state.saveConflict || !state.revision ||
      state.provider !== getCurrentProvider() || !sameAccount(state) || navigator.onLine === false) return false;
  if (state.verificationPending) {
    if (!await verifyCloudLink() || useProjectStore.getState().generation !== state.generation) return false;
    return syncDocument();
  }
  const hash = bodyHash();
  if (hash === state.lastSavedHash) return false;
  const identity = authIdentity();
  if (savedLocally?.generation !== state.generation || savedLocally.hash !== hash ||
      savedLocally.identity !== identity) {
    if (!await persistDocument()) return false;
  }
  const latest = useProjectStore.getState();
  if (latest.generation !== state.generation || latest.revision !== state.revision ||
      latest.saveConflict || latest.saving || authIdentity() !== identity || hash !== bodyHash()) return false;
  return latest.save();
}

function retrySync() { void syncDocument(); }

export async function startAutoSave() {
  if (autoSaveInterval) return;
  const generation = useProjectStore.getState().generation;
  window.addEventListener('online', retrySync);
  autoSaveInterval = setInterval(retrySync, 30_000);
  await startLocalAutoSave(persistDocument, {
    canRestore: () => generation === useProjectStore.getInitialState().generation &&
      useProjectStore.getState().generation === generation,
    onRestored: restoreBinding,
  });
}

export function stopAutoSave() {
  stopLocalAutoSave();
  window.removeEventListener('online', retrySync);
  if (autoSaveInterval) clearInterval(autoSaveInterval);
  autoSaveInterval = null;
  savedLocally = null;
}
