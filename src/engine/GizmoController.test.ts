import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { SDFNodeUI } from '../types/operations';
import { applyWorldSelectionDelta, GizmoController, selectionPivot, snapTranslationToObjects } from './GizmoController';
import { nodeWorldBounds } from './nodeBounds';
import { attributePointDetails } from './sdfPicking';
import type { ThreeEngine } from './ThreeEngine';
import { forwardBendPoint } from '../worker/sdf/bend';
import { useModelerStore } from '../store/modelerStore';
import { useViewportStore } from '../store/viewportStore';
import { useModalStore } from '../store/modalStore';

describe('moving a selection through a bend', () => {
  const node = (kind: string, params: SDFNodeUI['params'], ...children: SDFNodeUI[]): SDFNodeUI =>
    ({ id: kind, kind, label: kind, params, children, enabled: true });
  const bent = (y = 30) => node('bend', { axis: 1, direction: 0, angle: 170, origin: 0, extent: 20 },
    node('translate', { x: 0, y, z: 0 }, node('sphere', { radius: 1 })));
  const wrappers = new Map<string, [string, string, string]>([['sphere', ['move', 'rotate', 'scale']]]);

  it.each([-30, 30])('puts hover bounds and pivots on the visible tail at y=%i', (y) => {
    const tree = bent(y);
    const point = forwardBendPoint([0, y, 0], 1, 0, 170, 0, 20);
    expect(nodeWorldBounds(tree, 'sphere')).toEqual(nodeWorldBounds(tree, 'bend'));
    for (const pivot of ['object-origin', 'bounds-center', 'selection-center'] as const) {
      const origin = selectionPivot(tree, ['sphere'], 'sphere', pivot, [0, 0, 0]);
      expect(origin.distanceTo(new THREE.Vector3(...point))).toBeLessThan(1e-10);
    }
  });

  it('tracks the grabbed point across the arc and the tangent under outer transforms', () => {
    const tree = node('rotate', { x: 30, y: -20, z: 10 }, node('scale', { x: 2, y: 1, z: 1 }, bent(9)));
    const rotation = new THREE.Euler(Math.PI / 6, -Math.PI / 9, Math.PI / 18, 'ZYX');
    const world = (y: number) => new THREE.Vector3(...forwardBendPoint([0, y, 1], 1, 0, 170, 0, 20))
      .multiply(new THREE.Vector3(2, 1, 1)).applyEuler(rotation);
    const start = world(9), end = world(13);
    const delta = new THREE.Matrix4().makeTranslation(end.clone().sub(start));
    const moved = applyWorldSelectionDelta(tree, ['sphere'], delta, wrappers, start);
    const hit = attributePointDetails(moved, end.toArray())!;
    expect(new THREE.Vector3(...hit.localPoint).distanceTo(new THREE.Vector3(0, 0, 1))).toBeLessThan(1e-10);
  });

  it('rejects a folded move and unsupported rigid transforms within a bend', () => {
    expect(() => applyWorldSelectionDelta(bent(0), ['sphere'], new THREE.Matrix4().makeTranslation(6, 0, 0), wrappers))
      .toThrow(/bend radius/);
    for (const delta of [new THREE.Matrix4().makeRotationX(1), new THREE.Matrix4().makeScale(2, 1, 1)]) {
      expect(() => applyWorldSelectionDelta(bent(), ['sphere'], delta, wrappers)).toThrow(/select the Bend/);
    }
    const group = node('union', { smooth: 0 }, bent(), node('box', { width: 1, height: 1, depth: 1 }));
    expect(() => applyWorldSelectionDelta(group, ['sphere', 'box'], new THREE.Matrix4(), wrappers))
      .toThrow(/select the Bend/);
  });

  it('prevents a jump between tails when a U-shaped selection has an ambiguous pivot', () => {
    const tree = node('bend', bent().params, node('box', { width: 2, height: 80, depth: 2 }));
    const start = selectionPivot(tree, ['box'], 'box', 'selection-center', [0, 0, 0]);
    const delta = new THREE.Matrix4().makeTranslation(0, -0.01, 0);
    expect(() => applyWorldSelectionDelta(tree, ['box'], delta, wrappers, start)).toThrow(/Object origin/);
  });

  it('moves once in World X, undoes in one step, and explains unavailable handles', () => {
    useModelerStore.getState().resetDocument(bent());
    useModelerStore.getState().selectNode('sphere');
    useViewportStore.setState({ gizmoMode: 'translate', gizmoPivot: 'object-origin', gizmoSpace: 'world' });
    const gizmoScene = new THREE.Scene();
    const controller = new GizmoController({
      gizmoScene, camera: new THREE.PerspectiveCamera(), controls: {}, invalidate() {},
      renderer: { domElement: document.createElement('canvas') },
    } as unknown as ThreeEngine);
    try {
      const handles = gizmoScene.children[1] as unknown as {
        object: THREE.Object3D; enabled: boolean; dragging: boolean; dispatchEvent(event: { type: string }): void;
      };
      const initial = handles.object.position.clone();
      expect(initial.x).toBeCloseTo(26.07708);
      handles.dragging = true;
      handles.object.position.x += 1;
      handles.dispatchEvent({ type: 'objectChange' });
      handles.dragging = false;
      expect(handles.object.position.distanceTo(initial.clone().add(new THREE.Vector3(1, 0, 0)))).toBeLessThan(1e-9);
      useModelerStore.getState().undo();
      expect(handles.object.position.distanceTo(initial)).toBeLessThan(1e-9);
      useViewportStore.getState().setGizmoMode('rotate');
      expect(handles.enabled).toBe(false);
      expect(useModalStore.getState().toastMessage).toContain('select the Bend');
      useModelerStore.getState().selectNode('bend');
      expect(handles.enabled).toBe(true);
    } finally {
      controller.dispose();
      useModelerStore.getState().resetDocument(null);
      useViewportStore.setState({ gizmoMode: 'translate', gizmoPivot: 'selection-center', dragging: false });
    }
  });
});

describe('multi-selection gizmo transforms', () => {
  it('resolves object, primary bounds, selection, and custom pivots explicitly', () => {
    const tree: SDFNodeUI = {
      id: 'root', kind: 'union', label: 'Union', params: {}, enabled: true,
      children: [
        { id: 'ta', kind: 'translate', label: 'A position', params: { x: 0, y: 0, z: 0 }, enabled: true, children: [
          { id: 'a', kind: 'box', label: 'A', params: { width: 2, height: 2, depth: 2 }, enabled: true, children: [] },
        ] },
        { id: 'tb', kind: 'translate', label: 'B position', params: { x: 10, y: 0, z: 0 }, enabled: true, children: [
          { id: 'b', kind: 'box', label: 'B', params: { width: 4, height: 2, depth: 2 }, enabled: true, children: [] },
        ] },
      ],
    };
    expect(selectionPivot(tree, ['a', 'b'], 'a', 'object-origin', [9, 8, 7]).toArray()).toEqual([0, 0, 0]);
    expect(selectionPivot(tree, ['a', 'b'], 'a', 'bounds-center', [9, 8, 7]).toArray()).toEqual([0, 0, 0]);
    expect(selectionPivot(tree, ['a', 'b'], 'a', 'selection-center', [9, 8, 7]).toArray()).toEqual([5.5, 0, 0]);
    expect(selectionPivot(tree, ['a', 'b'], 'a', 'custom', [9, 8, 7]).toArray()).toEqual([9, 8, 7]);
  });

  it('snaps to unselected bounds by projected pixel distance', () => {
    const tree: SDFNodeUI = {
      id: 'root', kind: 'union', label: 'Union', params: {}, enabled: true,
      children: [
        { id: 'a', kind: 'box', label: 'A', params: { width: 2, height: 2, depth: 2 }, enabled: true, children: [] },
        { id: 'tb', kind: 'translate', label: 'B position', params: { x: 10, y: 0, z: 0 }, enabled: true, children: [
          { id: 'b', kind: 'box', label: 'B', params: { width: 2, height: 2, depth: 2 }, enabled: true, children: [] },
        ] },
      ],
    };
    const camera = new THREE.OrthographicCamera(-50, 50, 50, -50, 0.1, 1000);
    camera.position.set(0, 0, 100);
    camera.lookAt(0, 0, 0);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    const near = snapTranslationToObjects(tree, ['a'], new THREE.Vector3(8.9, 0, 0), camera, { width: 1000, height: 1000 });
    expect(near?.position.toArray()).toEqual([9, 0, 0]);
    expect(near?.label).toContain('min X');
    expect(snapTranslationToObjects(tree, ['a'], new THREE.Vector3(7, 0, 0), camera, { width: 1000, height: 1000 })).toBeNull();
  });

  it('applies one world delta in each selected node local space', () => {
    const tree: SDFNodeUI = {
      id: 'root', kind: 'union', label: 'Union', params: {}, enabled: true,
      children: [
        { id: 'a', kind: 'box', label: 'A', params: { width: 1, height: 1, depth: 1 }, enabled: true, children: [] },
        {
          id: 'parent', kind: 'rotate', label: 'Rotated', params: { x: 0, y: 0, z: 90 }, enabled: true,
          children: [{ id: 'b', kind: 'sphere', label: 'B', params: { radius: 1 }, enabled: true, children: [] }],
        },
      ],
    };
    const ids = new Map<string, [string, string, string]>([
      ['a', ['at', 'ar', 'as']],
      ['b', ['bt', 'br', 'bs']],
    ]);
    const moved = applyWorldSelectionDelta(
      tree,
      ['a', 'b'],
      new THREE.Matrix4().makeTranslation(10, 0, 0),
      ids,
    );

    expect(moved.children[0]).toMatchObject({ id: 'at', kind: 'translate', params: { x: 10, y: 0, z: 0 } });
    const localMove = moved.children[1].children[0];
    expect(localMove).toMatchObject({ id: 'bt', kind: 'translate' });
    expect(localMove.params.x).toBeCloseTo(0);
    expect(localMove.params.y).toBeCloseTo(-10);
    expect(localMove.children[0].id).toBe('b');
  });

  it('rotates separate nodes around the same explicit pivot without losing their ids', () => {
    const tree: SDFNodeUI = {
      id: 'root', kind: 'union', label: 'Union', params: {}, enabled: true,
      children: [
        { id: 'a', kind: 'box', label: 'A', params: {}, enabled: true, children: [] },
        { id: 'b', kind: 'sphere', label: 'B', params: {}, enabled: true, children: [] },
      ],
    };
    const ids = new Map<string, [string, string, string]>([
      ['a', ['at', 'ar', 'as']],
      ['b', ['bt', 'br', 'bs']],
    ]);
    const delta = new THREE.Matrix4()
      .makeTranslation(5, 0, 0)
      .multiply(new THREE.Matrix4().makeRotationZ(Math.PI / 2))
      .multiply(new THREE.Matrix4().makeTranslation(-5, 0, 0));
    const rotated = applyWorldSelectionDelta(tree, ['a', 'b'], delta, ids);

    expect(rotated.children[0].params).toMatchObject({ x: 5, y: -5 });
    expect(rotated.children[0].children[0].params.z).toBeCloseTo(90);
    expect(JSON.stringify(rotated)).toContain('"id":"a"');
    expect(JSON.stringify(rotated)).toContain('"id":"b"');
  });
});
