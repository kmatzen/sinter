import { useState, useEffect, useRef } from 'react';
import { Cloud, Download, FilePlus2, FolderOpen, HardDrive, Plus, Save, Trash2, X } from 'lucide-react';
import { ConnectStorage } from './ConnectStorage';
import { downloadProjectFile, supportsProjectFileSave } from '../../storage/projectFiles';
import { useTreeUiStore } from '../../store/treeUiStore';
import { useModelerStore } from '../../store/modelerStore';
import { useModalStore } from '../../store/modalStore';
import { useAuthStore, getCurrentProvider } from '../../store/authStore';
import { captureDraft, useProjectStore, deleteCloudProject, loadThumbnail, requestDocumentReplacement, downloadDocument, openProjectFile, saveFile } from '../../store/projectStore';
import { getStorageProvider, type ProviderName, type ProjectMeta } from '../../storage';
import { ensureConsent } from '../../store/consent';
import { newLocalCopyDestination, deleteLocalCopy, listLocalCopies, readLocalCopy, type LocalCopy } from '../../storage/localCopies';
import {
  deleteLocalBackup, openLocalBackup, readLocalBackupForMove, readLocalBackupJSON,
  useLocalBackupStore,
} from '../../store/localPersist';
import { encodeTransferredProject, moveCloudProjectToLocal } from '../../storage/projectTransfer';
import { decodeProjectDocument } from '../../types/documentDecoder';
import { useDialogFocus } from '../ui/useDialogFocus';

interface CloudProject extends ProjectMeta {
  source: 'cloud';
  provider: ProviderName;
  thumbnail: string | null;
}

const DRAFT = 'local_default';

interface Props {
  connect?: boolean;
  onClose: () => void;
  onLoaded: () => void;
  onImport?: () => void;
}

async function getLocalProjects(): Promise<LocalCopy[]> {
  const [json, copies] = await Promise.all([
    readLocalBackupJSON(),
    listLocalCopies().catch(() => [] as LocalCopy[]), // Legacy draft can still open without IndexedDB.
  ]);
  if (json) {
    try {
      const data = decodeProjectDocument(JSON.parse(json));
      copies.unshift({
        id: DRAFT,
        name: data.projectName || 'Untitled',
        savedAt: useLocalBackupStore.getState().lastSavedAt ?? new Date().toISOString(),
      });
    } catch { /* A corrupted autosave must not hide independent copies. */ }
  }
  return copies;
}

export function ProjectList({ connect, onClose, onLoaded, onImport }: Props) {
  const [cloudProjects, setCloudProjects] = useState<CloudProject[]>([]);
  const [localProjectList, setLocalProjectList] = useState<LocalCopy[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState('');
  const saving = useProjectStore(s => s.saving);
  const saveError = useProjectStore(s => s.saveError);
  const file = useProjectStore(s => s.fileLink);
  const linked = useProjectStore(s => !!s.projectId);
  const hasRevision = useProjectStore(s => !!s.revision);
  const paused = useProjectStore(s => s.saveConflict || s.verificationPending || !!s.saveError);
  const name = useModelerStore(s => s.projectName);
  const pending = useTreeUiStore(s => !!s.textDraft);
  const nativeSave = supportsProjectFileSave();
  const busy = opening || saving || pending;
  const [toast, setToast] = useState<string | null>(null);
  const user = useAuthStore((s) => s.user);
  const providerName = user?.provider === 'google' ? 'Google Drive' : 'GitHub Gists';
  const loadProject = useProjectStore((s) => s.loadProject);
  const createProject = useProjectStore((s) => s.createProject);
  const loadLocalDocument = useProjectStore((s) => s.loadLocalDocument);
  const surface = useRef<HTMLDivElement>(null);
  useDialogFocus(surface, onClose);
  useEffect(() => {
    if (connect) surface.current?.querySelector<HTMLButtonElement>('[aria-label="Connect cloud storage"] button:enabled')?.focus();
  }, [connect]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    async function loadCloud() {
      setLoading(true);
      setLoadFailed(false);
      setCloudProjects([]);
      const provider = getCurrentProvider();
      if (!provider) {
        setLoading(false);
        return;
      }
      try {
        const accessToken = await useAuthStore.getState().getAccessToken();
        const storage = getStorageProvider(provider);
        const list = await storage.list(accessToken, controller.signal);
        if (cancelled) return;
        const withThumbs: CloudProject[] = await Promise.all(
          list.map(async (p) => ({
            ...p,
            source: 'cloud' as const,
            provider,
            thumbnail: await loadThumbnail(provider, p.externalId),
          })),
        );
        if (!cancelled) setCloudProjects(withThumbs);
      } catch (err) {
        if (controller.signal.aborted) return;
        setLoadFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void loadCloud();
    return () => { cancelled = true; controller.abort(); };
  }, [user?.id, user?.provider, reload]);

  useEffect(() => {
    let cancelled = false;
    void getLocalProjects().then((projects) => { if (!cancelled) setLocalProjectList(projects); });
    return () => { cancelled = true; };
  }, []);

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 2000);
  }

  const selectCloud = (p: CloudProject) => requestDocumentReplacement(async () => {
    try {
      await loadProject(p.provider, p.externalId, p.name, undefined, () => !!surface.current);
      onLoaded();
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Failed to load');
    }
  });

  const selectLocal = (p: LocalCopy) => requestDocumentReplacement(async () => {
    try {
      const unchanged = captureDraft();
      const open = (raw: string) => {
        if (!surface.current || !unchanged() || useTreeUiStore.getState().textDraft) {
          throw new Error('The project changed while opening. Your edits were kept.');
        }
        const data = decodeProjectDocument(JSON.parse(raw));
        loadLocalDocument(data.projectName || 'Untitled', data.tree, data.parameters, data.views, data.measurements, data.units, data.components, data.configurations, data.activeConfigurationId, data.checkpoints);
      };
      if (p.id === DRAFT) await openLocalBackup(open);
      else open(await readLocalCopy(p.id));
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Local backup could not be opened');
      return;
    }
    onLoaded();
  });

  const handleDeleteCloud = (p: CloudProject, e: React.MouseEvent) => {
    e.stopPropagation();
    useModalStore.getState().showConfirm(
      `Delete "${p.name}" from your ${p.provider === 'google' ? 'Drive' : 'Gists'}? This cannot be undone.`,
      async () => {
        try {
          await deleteCloudProject(p.provider, p.externalId);
          setCloudProjects((prev) => prev.filter((x) => x.externalId !== p.externalId));
          showToast(`Deleted "${p.name}"`);
        } catch (err: unknown) {
          showToast(err instanceof Error ? err.message : 'Delete failed');
        }
      },
    );
  };

  const handleDeleteLocal = (p: LocalCopy, e: React.MouseEvent) => {
    e.stopPropagation();
    useModalStore.getState().showConfirm(
      `Delete the ${p.id === DRAFT ? 'draft' : 'local copy'} of “${p.name}” from this browser?`,
      async () => {
        try {
          if (p.id === DRAFT) await deleteLocalBackup();
          else await deleteLocalCopy(p.id);
          setLocalProjectList(await getLocalProjects());
          showToast('Deleted from browser');
        } catch (error) {
          showToast(error instanceof Error ? error.message : 'Local delete failed');
        }
      },
    );
  };

  const handleOpen = async () => {
    setOpening(true);
    setOpenError('');
    try {
      await openProjectFile(onLoaded, () => !!surface.current);
    } catch (error) {
      setOpenError(error instanceof Error ? error.message : 'Could not open this project file.');
    } finally {
      setOpening(false);
    }
  };

  const downloadLocal = async (p: LocalCopy) => {
    try {
      const json = p.id === DRAFT ? await readLocalBackupJSON() : await readLocalCopy(p.id);
      if (!json) throw new Error('This draft is no longer available.');
      const data = decodeProjectDocument(JSON.parse(json));
      downloadProjectFile(data.projectName, encodeTransferredProject(data.projectName, data));
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Download failed');
    }
  };

  const handleDownloadCloud = async (p: CloudProject, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const accessToken = await useAuthStore.getState().getAccessToken();
      const body = await getStorageProvider(p.provider).read(accessToken, p.externalId);
      downloadProjectFile(p.name, encodeTransferredProject(p.name, body));
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Download failed');
    }
  };

  const moveToLocal = async (p: CloudProject) => {
    try {
      if (!await ensureConsent('local')) return;
      const result = await moveCloudProjectToLocal({
        destination: newLocalCopyDestination(),
        projectName: p.name,
        readSource: async () => {
          const accessToken = await useAuthStore.getState().getAccessToken();
          return getStorageProvider(p.provider).read(accessToken, p.externalId);
        },
        deleteSource: revision => deleteCloudProject(p.provider, p.externalId, revision),
      });
      if (result.status === 'moved') setCloudProjects((prev) => prev.filter((x) => x.externalId !== p.externalId));
      setLocalProjectList(await getLocalProjects());
      showToast(result.status === 'moved'
        ? `Moved "${p.name}" to browser`
        : `Copied "${p.name}" to browser. The cloud original was kept for safety.`);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Move failed');
    }
  };

  const handleMoveToLocal = (p: CloudProject, e: React.MouseEvent) => {
    e.stopPropagation();
    useModalStore.getState().showConfirm(
      `Keep “${p.name}” as a local copy in this browser and delete it from ${providerName}?`,
      () => { void moveToLocal(p); },
      { confirmLabel: 'Move to browser' },
    );
  };

  const moveToCloud = async (draft: NonNullable<Awaited<ReturnType<typeof readLocalBackupForMove>>>) => {
    const provider = getCurrentProvider();
    if (!provider) {
      showToast('Sign in to enable cloud storage');
      return;
    }
    try {
      const data = decodeProjectDocument(JSON.parse(draft.json));
      const accessToken = await useAuthStore.getState().getAccessToken();
      const storage = getStorageProvider(provider);
      const name = data.projectName || 'Untitled';
      const result = await storage.create(accessToken, name, {
        version: 2,
        thumbnail: data.thumbnail,
        tree: data.tree ?? null,
        checkpoints: data.checkpoints,
        parameters: data.parameters,
        views: data.views,
        measurements: data.measurements,
        units: data.units,
        components: data.components,
        configurations: data.configurations,
        activeConfigurationId: data.activeConfigurationId,
      });
      const moved = await draft.removeIfUnchanged();
      setLocalProjectList(await getLocalProjects());
      setCloudProjects((prev) => [
        {
          externalId: result.externalId,
          name,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          source: 'cloud',
          provider,
          thumbnail: null,
        },
        ...prev,
      ]);
      showToast(moved
        ? `Moved "${name}" to cloud`
        : `Copied "${name}" to cloud. The browser draft was kept.`);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Move failed');
    }
  };

  const handleMoveToCloud = async () => {
    const draft = await readLocalBackupForMove();
    if (!draft) return showToast('This draft is no longer available.');
    useModalStore.getState().showConfirm(
      `Upload this browser draft to ${providerName} and remove the draft from this browser?`,
      () => { void moveToCloud(draft); },
      { confirmLabel: 'Move to cloud' },
    );
  };

  const formatDate = (d: string) => {
    try {
      return new Date(d).toLocaleDateString(undefined, {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      });
    } catch { return d; }
  };

  const action = 'tap-h inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-2 text-xs font-medium disabled:opacity-50';
  const secondary = { background: 'var(--bg-elevated)', color: 'var(--text-primary)', border: '1px solid var(--border-default)' };
  const heading = 'flex items-center gap-2 text-sm font-medium';
  const muted = { color: 'var(--text-muted)' };
  const divider = { borderTop: '1px solid var(--border-subtle)' };
  const icon = 'tap inline-flex items-center justify-center p-2 rounded hover:bg-white/5';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2" style={{ background: 'rgba(0,0,0,0.6)' }} onClick={onClose}>
      <div ref={surface} role="dialog" aria-modal="true" aria-labelledby="projects-title"
           className="w-full max-w-xl max-h-[92dvh] flex flex-col rounded-xl overflow-hidden shadow-2xl"
           style={{ background: 'var(--bg-panel)', border: '1px solid var(--border-default)', color: 'var(--text-primary)' }}
           onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-2 px-4 sm:px-5 py-3 shrink-0" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
          <h2 id="projects-title" className="mr-auto text-base font-semibold">Projects</h2>
          <button onClick={() => requestDocumentReplacement(() => { createProject(); onLoaded(); })} disabled={busy}
                  className={action} style={secondary}><Plus size={14} />New project</button>
          <button onClick={onClose} aria-label="Close projects" className={icon} style={muted}><X size={17} /></button>
        </div>
        <div className="min-h-0 overflow-y-auto overscroll-contain">
          <section className="px-4 sm:px-5 py-4">
            <div className={heading}><FolderOpen size={16} style={{ color: 'var(--accent)' }} />Project files</div>
            <p className="mt-1 mb-3 text-xs leading-relaxed break-words" style={{ color: 'var(--text-secondary)' }}>
              {file ? <>Save updates to <strong>{file.handle.name}</strong> while this tab is open. Reopen the file after a reload.</>
                : nativeSave && !linked ? 'Choose a folder on this device or a synced folder. Save will update that file until you reload.'
                : 'Open or download an editable .sinter.json file. Store it on your device or in a synced folder.'}
            </p>
            <div className="flex gap-2 flex-wrap">
              <button className={action} aria-label="Open project file" style={{ background: 'var(--accent)', color: 'var(--bg-deep)' }}
                      onClick={handleOpen} disabled={busy}>
                <FolderOpen size={15} />{opening ? 'Opening…' : 'Open file'}
              </button>
              {nativeSave && <button className={action} style={secondary} disabled={busy} onClick={async () => {
                setOpenError('');
                if (await saveFile()) onClose();
              }}><FilePlus2 size={15} />{linked ? 'Save a file copy' : 'Save file as…'}</button>}
              <button className={action} aria-label="Download project file" title="Download project file" style={secondary}
                      onClick={downloadDocument} disabled={busy}>
                <Download size={15} /><span className={nativeSave ? 'hidden sm:inline' : ''}>Download</span>
              </button>
            </div>
            {(openError || saveError || pending) && <p className="mt-2 break-words text-xs" role="alert" style={{ color: 'var(--accent-red)' }}>
              {pending ? 'Apply or revert the text edit first.' : openError || saveError}
            </p>}
          </section>

          <section className="px-4 sm:px-5 py-4" style={divider}>
            <h3 className={heading}><HardDrive size={16} style={muted} />This browser</h3>
            <p className="mt-1 text-xs leading-relaxed" style={muted}>Drafts autosave here. Clearing site data removes drafts and local copies.</p>
            {localProjectList.map(p => (
              <div key={p.id} className="flex items-center mt-2 gap-1 rounded-md" style={{ background: 'var(--bg-surface)' }}>
                <button onClick={() => selectLocal(p)} disabled={busy}
                        aria-label={p.id === DRAFT ? `Open ${p.name} from browser storage` : `Open ${p.name} local copy`}
                        className="tap-h flex-1 min-w-0 text-left pl-3 py-2">
                  <span className="block text-sm truncate">{p.name}</span>
                  <span className="block text-[11px]" style={muted}>{p.id === DRAFT ? 'Browser draft' : 'Local copy'} · {formatDate(p.savedAt)}</span>
                </button>
                {user && !linked && p.id === DRAFT && <button onClick={handleMoveToCloud} disabled={busy} className={icon} style={muted}
                  title="Move to cloud storage" aria-label={`Move ${p.name} to ${providerName}`}><Cloud size={15} /></button>}
                <button onClick={() => downloadLocal(p)} className={icon} title="Download this version" style={muted}
                        aria-label={`Download ${p.name} ${p.id === DRAFT ? 'draft' : 'local copy'}`}><Download size={15} /></button>
                <button disabled={busy} onClick={e => handleDeleteLocal(p, e)} className={icon} title="Delete from browser" style={muted}
                        aria-label={`Delete ${p.name} ${p.id === DRAFT ? 'draft' : 'local copy'}`}><Trash2 size={14} /></button>
              </div>
            ))}
          </section>

          <section className="px-4 sm:px-5 py-4" style={divider}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h3 className={heading}><Cloud size={16} style={muted} />{user ? providerName : 'Your cloud storage'}</h3>
              {user && onImport && <button onClick={onImport} className="tap-h text-xs underline" style={muted}>Import files to cloud</button>}
            </div>
            {!user ? <ConnectStorage /> : <>
              <p className="mt-1 text-xs leading-relaxed break-words" style={muted}>
                {!linked ? `Save “${name || 'Untitled'}” to your account to start syncing changes.`
                  : paused ? 'Cloud sync is paused.'
                  : !hasRevision ? 'Automatic sync unavailable. Save manually to update this project.'
                  : `Changes sync to ${providerName} while this project is open.`}
                {user.provider === 'github' && ' Anyone with a Gist link can read it.'}
              </p>
              {!linked && <button className={action + ' mt-2'} style={secondary} disabled={busy} onClick={async () => {
                if (await useProjectStore.getState().save('cloud')) {
                  onClose();
                  useModalStore.getState().showToast(`Saved to ${providerName}`);
                }
              }}><Save size={14} />Save to {providerName}</button>}
              {loading && <p role="status" className="mt-3 text-xs" style={muted}>Loading projects…</p>}
              {loadFailed && <div role="alert" className="mt-3 text-xs">Could not load projects. <button className="tap-h underline" onClick={() => setReload(n => n + 1)}>Retry</button></div>}
              {cloudProjects.map(p => (
                <div key={p.externalId} className="flex items-center gap-1 mt-2 rounded-md" style={{ background: 'var(--bg-surface)' }}>
                  <button onClick={() => selectCloud(p)} disabled={busy} aria-label={`Open ${p.name} from ${providerName}`}
                          className="tap-h flex flex-1 min-w-0 items-center gap-2 text-left pl-3 py-2">
                    {p.thumbnail && <img src={p.thumbnail} alt="" className="hidden sm:block w-10 h-10 rounded object-cover shrink-0" />}
                    <span className="min-w-0"><span className="block text-sm truncate">{p.name}</span>
                      <span className="block text-[11px]" style={muted}>{formatDate(p.updatedAt)}</span></span>
                  </button>
                  <button disabled={busy} onClick={e => handleMoveToLocal(p, e)} className={icon} style={muted} title="Move to browser storage"
                          aria-label={`Move ${p.name} to this browser`}><HardDrive size={15} /></button>
                  <button onClick={e => handleDownloadCloud(p, e)} className={icon} style={muted} title="Download as .json file"
                          aria-label={`Download ${p.name} from ${providerName}`}><Download size={15} /></button>
                  <button disabled={busy} onClick={e => handleDeleteCloud(p, e)} className={icon} style={muted} title="Delete from cloud"
                          aria-label={`Delete ${p.name} from ${providerName}`}><Trash2 size={14} /></button>
                </div>
              ))}
            </>}
          </section>
        </div>
        {toast && <div role="status" aria-live="polite" className="px-4 py-2 text-xs text-center" style={divider}>{toast}</div>}
      </div>
    </div>
  );
}
