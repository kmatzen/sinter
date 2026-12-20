import { useRef, useState } from 'react';
import type { ProviderName } from '../../storage/types';
import { useAuthStore } from '../../store/authStore';
import { ensureConsent } from '../../store/consent';
import { useLocalBackupStore } from '../../store/localPersist';
import { captureDraft, persistDocument } from '../../store/projectStore';
import { useTreeUiStore } from '../../store/treeUiStore';

const providers = { google: 'Google Drive', github: 'GitHub' } as const;

function blockReason(pendingText: boolean, status: ReturnType<typeof useLocalBackupStore.getState>['status']) {
  if (pendingText) return 'Apply or revert the text edit before signing in.';
  if (status === 'conflict') return 'Resolve the browser draft conflict before signing in.';
  if (status === 'failed') return 'Fix the browser backup before signing in.';
  return null;
}

export function ConnectStorage() {
  const surface = useRef<HTMLElement>(null);
  const [pending, setPending] = useState<ProviderName | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pendingText = useTreeUiStore(s => !!s.textDraft);
  const status = useLocalBackupStore(s => s.status);
  const blocked = blockReason(pendingText, status);

  const connect = async (provider: ProviderName) => {
    if (pending || blocked) return;
    const unchanged = captureDraft();
    const canContinue = () => {
      if (!surface.current || useAuthStore.getState().user) return false;
      if (blockReason(!!useTreeUiStore.getState().textDraft, useLocalBackupStore.getState().status)) return false;
      if (unchanged()) return true;
      setError('The project changed. Sign in again to keep your latest edits.');
      return false;
    };
    setPending(provider);
    setError(null);
    try {
      if (!await ensureConsent('signin') || !canContinue()) return;
      if (!await persistDocument()) {
        setError('Could not save your browser draft. Sign-in paused.');
        return;
      }
      if (canContinue()) await useAuthStore.getState().signIn(provider);
    } catch {
      setError(`Could not start sign-in with ${providers[provider]}. Please try again.`);
    } finally {
      setPending(null);
    }
  };

  return (
    <section ref={surface} aria-label="Connect cloud storage" className="min-w-0 mt-1 text-xs leading-relaxed"
      style={{ color: 'var(--text-secondary)' }}>
      <p>Sign in for cloud storage. Your project stays local until you upload it.</p>
      <div className="grid grid-cols-2 gap-2 my-2">
        {(['google', 'github'] as const).map(provider => (
          <button key={provider} type="button" aria-label={`Sign in with ${providers[provider]}`}
            disabled={!!pending || !!blocked} onClick={() => void connect(provider)}
            className="min-h-[44px] rounded-md px-2 py-1 font-medium disabled:opacity-60"
            style={{ color: 'var(--text-primary)', background: 'var(--bg-elevated)', border: '1px solid var(--border-default)' }}>
            {providers[provider]}
          </button>
        ))}
      </div>
      <p className="text-[11px]">Anyone with a GitHub Gist link can read that project.</p>
      {(blocked || error) ? <p className="mt-1" role="alert" style={{ color: 'var(--accent)' }}>{blocked || error}</p>
        : pending && <p className="mt-1" role="status">Preparing sign-in with {providers[pending]}…</p>}
    </section>
  );
}
