import { useEffect } from 'react';
import { currentProjectJSON, useLocalBackupStore } from '../../store/localPersist';
import { useModelerStore } from '../../store/modelerStore';
import { saveLocalCopy, useProjectStore } from '../../store/projectStore';
import { useModalStore } from '../../store/modalStore';
import { triggerDownload } from '../../utils/download';

function warnBeforeLeaving(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = true;
}

function downloadCopy() {
  const name = useModelerStore.getState().projectName || 'Untitled';
  triggerDownload(new Blob([currentProjectJSON()], { type: 'application/json' }), `${name}-recovery.json`);
}

function confirmReload() {
  useModalStore.getState().showConfirm(
    'Discard unsaved changes in this tab and reload the latest browser backup? Keep or download a copy first to preserve these edits.',
    () => {
      window.removeEventListener('beforeunload', warnBeforeLeaving);
      window.location.reload();
    },
    { confirmLabel: 'Discard and reload' },
  );
}

export function LocalBackupConflictBanner() {
  const saving = useProjectStore((s) => s.saving);
  const conflict = useLocalBackupStore((s) => s.status === 'conflict' ? s.error : null);
  useEffect(() => {
    if (!conflict) return;
    window.addEventListener('beforeunload', warnBeforeLeaving);
    return () => window.removeEventListener('beforeunload', warnBeforeLeaving);
  }, [conflict]);

  if (!conflict) return null;
  return (
    <div role="alert" className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 px-4 py-2 text-xs"
         style={{ background: 'var(--bg-elevated)', borderBottom: '1px solid var(--accent-red)' }}>
      <span>{conflict}</span>
      <button className="py-1 font-medium underline disabled:opacity-50" disabled={saving}
              onClick={() => { void saveLocalCopy(); }}>Keep a local copy</button>
      <button className="py-1 font-medium underline" onClick={downloadCopy}>Download my copy</button>
      <button className="py-1 font-medium underline disabled:opacity-50" disabled={saving} onClick={confirmReload}>Reload latest</button>
    </div>
  );
}
