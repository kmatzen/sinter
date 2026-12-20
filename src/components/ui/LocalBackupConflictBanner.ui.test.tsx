import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { createLocalCopy } from '../../storage/localCopies';
import { useConsentStore } from '../../store/consent';
import { currentProjectJSON, useLocalBackupStore } from '../../store/localPersist';
import { useModelerStore } from '../../store/modelerStore';
import { useProjectStore } from '../../store/projectStore';
import { LocalBackupConflictBanner } from './LocalBackupConflictBanner';

vi.mock('../../storage/localCopies', () => ({ createLocalCopy: vi.fn() }));

it('keeps an editable copy of this tab without clearing the draft conflict', async () => {
  useConsentStore.setState({ granted: true });
  useModelerStore.getState().setProjectName('This tab');
  useLocalBackupStore.setState({ status: 'conflict', error: 'Another tab changed the browser backup.' });
  render(<LocalBackupConflictBanner />);
  fireEvent.click(screen.getByRole('button', { name: 'Keep a local copy' }));
  await waitFor(() => expect(createLocalCopy).toHaveBeenCalledWith(currentProjectJSON()));
  expect(useProjectStore.getState().saveError).toBeNull();
  expect(useLocalBackupStore.getState().status).toBe('conflict');
  expect(screen.getByRole('button', { name: 'Reload latest' })).toBeEnabled();
});
