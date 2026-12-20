import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../store/authStore';
import { useConsentStore } from '../../store/consent';
import { setLocalBackupBackendForTests, useLocalBackupStore, type LocalBackupBackend } from '../../store/localPersist';
import { useModelerStore } from '../../store/modelerStore';
import { useTreeUiStore } from '../../store/treeUiStore';
import { ConnectStorage } from './ConnectStorage';

const google = () => screen.getByRole('button', { name: 'Sign in with Google Drive' });
const github = () => screen.getByRole('button', { name: 'Sign in with GitHub' });
const signIn = vi.fn<ReturnType<typeof useAuthStore.getState>['signIn']>();
const write = vi.fn<LocalBackupBackend['write']>();
const originalAuth = useAuthStore.getState();

describe('ConnectStorage', () => {
  beforeEach(() => {
    signIn.mockReset().mockResolvedValue(undefined);
    write.mockReset().mockResolvedValue(undefined);
    setLocalBackupBackendForTests({ write, read: vi.fn(), clear: vi.fn() });
    useAuthStore.setState({ user: null, signIn });
    useConsentStore.setState({ granted: true, pendingReason: null });
    useModelerStore.getState().resetDocument(null, 'Guest draft');
    useModelerStore.getState().addPrimitive('box');
  });
  afterEach(() => {
    useAuthStore.setState(originalAuth);
    setLocalBackupBackendForTests(null);
  });

  it('requests consent and keeps the project open if permission is declined', async () => {
    useConsentStore.setState({ granted: false });
    render(<ConnectStorage />);
    fireEvent.click(google());
    expect(useConsentStore.getState().pendingReason).toBe('signin');
    expect(github()).toBeDisabled();
    await act(async () => useConsentStore.getState().decline());
    expect(google()).toBeEnabled();
    expect(write).not.toHaveBeenCalled();
    expect(signIn).not.toHaveBeenCalled();
  });

  it.each(['google', 'github'] as const)('backs up the draft before opening %s', async provider => {
    render(<ConnectStorage />);
    expect(screen.getByText(/Anyone with a GitHub Gist link/)).toBeVisible();
    fireEvent.click(provider === 'google' ? google() : github());
    await waitFor(() => expect(signIn).toHaveBeenCalledWith(provider));
    expect(write).toHaveBeenCalledBefore(signIn);
    expect(JSON.parse(write.mock.calls[0][0].json)).toMatchObject({ projectName: 'Guest draft', tree: { kind: 'box' } });
  });

  it('prevents leaving with an unapplied edit or a conflicting draft', () => {
    useTreeUiStore.getState().setTextDraft({ id: 'text', original: 'Text', value: '' });
    render(<ConnectStorage />);
    expect(google()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('text edit');
    act(() => {
      useTreeUiStore.getState().setTextDraft(null);
      useLocalBackupStore.setState({ status: 'conflict' });
    });
    expect(github()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('conflict');
  });

  it('blocks sign-in on a failed local write', async () => {
    write.mockRejectedValueOnce(new Error('quota'));
    render(<ConnectStorage />);
    fireEvent.click(google());
    expect(await screen.findByRole('alert')).toHaveTextContent('browser backup');
    expect(signIn).not.toHaveBeenCalled();
  });

  it('stops if the project changes during consent', async () => {
    useConsentStore.setState({ granted: false });
    render(<ConnectStorage />);
    fireEvent.click(github());
    useModelerStore.getState().setProjectName('New name');
    await act(async () => useConsentStore.getState().accept());
    expect(screen.getByRole('alert')).toHaveTextContent('project changed');
    expect(write).not.toHaveBeenCalled();
    expect(signIn).not.toHaveBeenCalled();
  });

  it('stops if the model changes before the local write completes', async () => {
    write.mockImplementationOnce(async () => { useModelerStore.getState().addPrimitive('sphere'); });
    render(<ConnectStorage />);
    fireEvent.click(github());
    expect(await screen.findByRole('alert')).toHaveTextContent('project changed');
    expect(signIn).not.toHaveBeenCalled();
  });

  it('does not redirect after closing Projects during consent', async () => {
    useConsentStore.setState({ granted: false });
    const { unmount } = render(<ConnectStorage />);
    fireEvent.click(google());
    unmount();
    await act(async () => useConsentStore.getState().accept());
    expect(write).not.toHaveBeenCalled();
    expect(signIn).not.toHaveBeenCalled();
  });

  it('re-enables provider choice after an OAuth startup error', async () => {
    signIn.mockRejectedValueOnce(new Error('Missing client ID'));
    render(<ConnectStorage />);
    fireEvent.click(github());
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not start sign-in with GitHub');
    expect(google()).toBeEnabled();
  });
});
