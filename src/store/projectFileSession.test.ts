import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadProjectFile, pickProjectFile, saveProjectFile } from '../storage/projectFiles';
import { decodeProjectDocument } from '../types/documentDecoder';
import { useModalStore } from './modalStore';
import { useModelerStore } from './modelerStore';
import { downloadDocument, isCloudDirty, openProjectFile, requestDocumentReplacement, saveFile, useProjectStore } from './projectStore';
import { useTreeUiStore } from './treeUiStore';

vi.mock('../storage/projectFiles', () => ({
  downloadProjectFile: vi.fn(), pickProjectFile: vi.fn(), saveProjectFile: vi.fn(),
}));

const link = { handle: { name: 'Part.sinter.json' } as FileSystemFileHandle, revision: 'v1' };
const saved = { kind: 'saved', link } as const;
const project = useProjectStore.getState;
const model = useModelerStore.getState;

describe('project file sessions', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    project().createProject();
    model().addPrimitive('box');
    vi.mocked(saveProjectFile).mockResolvedValue(saved);
  });
  afterEach(() => {
    useTreeUiStore.getState().setTextDraft(null);
    useModalStore.getState().hideConfirm();
  });

  it('only switches destinations on a successful save and detaches on New', async () => {
    vi.mocked(saveProjectFile).mockResolvedValueOnce(null).mockResolvedValueOnce({ kind: 'download' });
    expect(await saveFile()).toBe(false);
    expect(await saveFile()).toBe(false);
    expect(project().fileLink).toBeNull();
    expect(isCloudDirty()).toBe(true);
    expect(await saveFile()).toBe(true);
    expect(isCloudDirty()).toBe(false);
    model().setProjectName('New title');
    expect(await project().save()).toBe(true);
    expect(vi.mocked(saveProjectFile).mock.lastCall?.[2]).toBe(link);
    project().createProject();
    expect(project().fileLink).toBeNull();
  });

  it('does not apply a late write to another open document', async () => {
    vi.mocked(saveProjectFile).mockImplementationOnce(async (_name, _json, _link, current) => {
      expect(current!()).toBe(true);
      project().createProject();
      expect(current!()).toBe(false);
      return saved;
    });
    expect(await saveFile()).toBe(false);
    expect(project().fileLink).toBeNull();
    expect(project().saving).toBe(false);
    expect(model().tree).toBeNull();
  });

  it('retains the written revision and keeps newer edits dirty if they arrive while closing the file', async () => {
    vi.mocked(saveProjectFile).mockImplementationOnce(async (_name, _json, _link, current) => {
      model().setProjectName('Newest');
      expect(current!()).toBe(false);
      return saved;
    });
    expect(await saveFile()).toBe(false);
    expect(isCloudDirty()).toBe(true);
    expect(model().projectName).toBe('Newest');
    expect(project().fileLink).toBe(link);
  });

  it('does not replace an unsaved model when a file write fails', async () => {
    await saveFile();
    model().setProjectName('Modified');
    vi.mocked(saveProjectFile).mockRejectedValueOnce(new Error('Access denied'));
    const replace = vi.fn();
    requestDocumentReplacement(replace);
    await useModalStore.getState().confirmSecondaryAction?.();
    expect(replace).not.toHaveBeenCalled();
    expect(project().saveError).toMatch(/Access denied/);
    expect(project().fileLink).toBe(link);
    expect(isCloudDirty()).toBe(true);
  });

  it('exports the cloud project history without its link, conflict or credentials', async () => {
    const checkpoints = [{ id: 'old', name: 'First', createdAt: '2026-07-07T15:32:00.000Z', tree: null }];
    const binding = { provider: 'google' as const, projectId: 'abc', cloudAccountId: 'alice', revision: 'r2',
      saveError: 'Cloud changed', saveConflict: true, checkpoints };
    useProjectStore.setState(binding);
    expect(await saveFile()).toBe(true);
    expect(project()).toMatchObject({ ...binding, fileLink: null });
    expect(isCloudDirty()).toBe(true);
    downloadDocument();
    const json = vi.mocked(downloadProjectFile).mock.calls[0][1];
    expect(json).toEqual(vi.mocked(saveProjectFile).mock.calls[0][1]);
    expect(decodeProjectDocument(JSON.parse(json)).checkpoints).toMatchObject(checkpoints);
    expect(json).not.toMatch(/alice|projectId|revision|cloudAccountId|saveConflict|provider/);
  });

  it('ignores picker results after the dialog closes and does not resurrect a replaced document', async () => {
    const picked = { document: decodeProjectDocument({ version: 2, projectName: 'Other', tree: null }), link };
    vi.mocked(pickProjectFile).mockResolvedValue(picked);
    const opened = vi.fn();
    await openProjectFile(opened, () => false);
    const pending = openProjectFile(opened);
    project().createProject();
    await pending;
    expect(opened).not.toHaveBeenCalled();
    expect(project().fileLink).toBeNull();
    expect(useModalStore.getState().confirmVisible).toBe(false);
  });

  it('blocks both saving and replacing when a text edit has not been applied', async () => {
    useTreeUiStore.getState().setTextDraft({ id: 'text', original: 'A', value: '' });
    const replace = vi.fn();
    requestDocumentReplacement(replace);
    await expect(openProjectFile(replace)).rejects.toThrow(/Apply or revert/);
    expect(await saveFile()).toBe(false);
    downloadDocument();
    expect(replace).not.toHaveBeenCalled();
    expect(pickProjectFile).not.toHaveBeenCalled();
    expect(saveProjectFile).not.toHaveBeenCalled();
    expect(downloadProjectFile).not.toHaveBeenCalled();
  });
});
