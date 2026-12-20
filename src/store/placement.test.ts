import { it, expect } from 'vitest';
import { useModelerStore } from './modelerStore';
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
