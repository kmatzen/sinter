import { it, expect } from 'vitest';
import { MAX_HISTORY_ENTRIES, useModelerStore } from './modelerStore';
import { useTreeUiStore } from './treeUiStore';
import { isTreeExportable } from '../types/operations';

it('preserves preset children and makes reparenting a single undoable edit', () => {
  const state = useModelerStore.getState;
  state().resetDocument(null, 'Test');
  state().addPrimitive('box');
  state().addNodeFromData(null, { kind: 'translate', children: [{ kind: 'sphere' }] });
  const original = state().tree!;
  expect(original.children[1].children[0].kind).toBe('sphere');
  useTreeUiStore.getState().setCombineMode('subtract');
  state().moveNode(original.children[1].id, original.children[0].id, true);
  expect(state().tree!.kind).toBe('subtract');
  expect(isTreeExportable(state().tree)).toBe(true);
  state().undo();
  expect(state().tree).toEqual(original);
  useTreeUiStore.getState().resetViewState();
});

it('fills a lone missing cutter on an untargeted drop and restores both selections through undo/redo', () => {
  const state = useModelerStore.getState;
  state().resetDocument(null);
  state().addPrimitive('box');
  state().wrapSelected('subtract');
  const subtraction = state().tree!;
  const index = state().historyIndex;
  state().addNodeFromData(null, { kind: 'cylinder' });
  const cylinder = state().tree!.children[1];
  expect(state().tree!.kind).toBe('subtract');
  expect(cylinder.kind).toBe('cylinder');
  expect(state().selectedNodeId).toBe(cylinder.id);
  expect(isTreeExportable(state().tree)).toBe(true);
  expect(state().historyIndex).toBe(index + 1);
  state().undo();
  expect(state().tree).toEqual(subtraction);
  expect(state().selectedNodeId).toBe(subtraction.id);
  state().redo();
  expect(state().selectedNodeId).toBe(cylinder.id);
  state().undo();
  state().addNodeFromData(state().selectedNodeId, { kind: 'sphere' }, { paletteClick: true });
  state().redo();
  expect(state().tree!.children[1].kind).toBe('sphere');
});

it('preserves the missing base slot when dropping onto an empty cutter first', () => {
  const state = useModelerStore.getState;
  state().resetDocument(null);
  state().addNodeFromData(null, { kind: 'subtract' });
  const subtraction = state().tree!;
  state().addNodeFromData(null, { kind: 'cylinder' });
  expect(state().tree).toBe(subtraction); // ambiguous destination
  state().addNodeFromData(subtraction.id, { kind: 'cylinder' }, { slot: 1 });
  expect(state().tree!.children.map(n => n.kind)).toEqual(['_empty', 'cylinder']);
  state().addNodeFromData(state().selectedNodeId, { kind: 'box' }, { paletteClick: true });
  expect(state().tree!.children.map(n => n.kind)).toEqual(['box', 'cylinder']);
  expect(isTreeExportable(state().tree)).toBe(true);
});

it('reveals a nested slot and does not insert into locked operations', () => {
  const state = useModelerStore.getState;
  state().resetDocument(null);
  state().addNodeFromData(null, {
    kind: 'translate', children: [{ kind: 'subtract', children: [{ kind: 'box' }] }],
  });
  const root = state().tree!;
  const target = root.children[0];
  useTreeUiStore.getState().toggleLocked(target.id);
  state().addNodeFromData(null, { kind: 'cylinder' });
  expect(state().tree).toBe(root);
  useTreeUiStore.getState().toggleLocked(target.id);
  state().addNodeFromData(null, { kind: 'cylinder' });
  expect(state().tree!.children[0].children[1].kind).toBe('cylinder');
  expect(state().expandedNodes).toEqual(new Set([target.id, root.id]));
});

it('keeps the original multi-selection for a transaction and ignores nodes locked later', () => {
  const state = useModelerStore.getState;
  state().resetDocument(null);
  state().addPrimitive('box');
  state().addPrimitive('sphere');
  const [box, sphere] = state().tree!.children;
  state().selectNode(box.id, 'toggle');
  state().beginHistoryTransaction();
  state().removeSelected();
  state().commitHistoryTransaction();
  state().undo();
  expect(state().selectedNodeIds).toEqual([sphere.id, box.id]);
  expect(state().selectedNodeId).toBe(box.id);
  state().redo();
  useTreeUiStore.getState().toggleLocked(box.id);
  state().undo();
  expect(state().selectedNodeIds).toEqual([sphere.id]);
  expect(state().selectedNodeId).toBe(sphere.id);
});

it('keeps history aligned through the cap and an in-progress drag', () => {
  const state = useModelerStore.getState;
  state().resetDocument(null);
  state().addPrimitive('box');
  state().wrapSelected('subtract');
  state().addPrimitive('cylinder');
  const [box, cylinder] = state().tree!.children;
  expect(cylinder.kind).toBe('cylinder');
  for (let i = 0; i < MAX_HISTORY_ENTRIES + 1; i++) {
    state().selectNode(i % 2 ? box.id : cylinder.id);
    state().updateNodeParams(box.id, { width: 100 + i });
  }
  expect(state().selectionHistory).toHaveLength(MAX_HISTORY_ENTRIES);
  state().undo();
  state().beginHistoryTransaction();
  state().updateNodeParams(box.id, { width: 300 });
  const cursor = state().historyIndex;
  state().undo();
  expect(state().historyIndex).toBe(cursor);
  state().redo();
  expect(state().historyIndex).toBe(cursor);
  state().commitHistoryTransaction();
  state().undo();
  expect(state().selectedNodeId).toBe(cylinder.id);
  state().undo();
  expect(state().selectedNodeId).toBe(box.id);
});
