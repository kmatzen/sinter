import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThreeEngine, interactivePixelRatio, viewportChangeAffectsCanvas } from './ThreeEngine';
import { useModelerStore } from '../store/modelerStore';
import { useViewportStore } from '../store/viewportStore';

function harness() {
  const camera = new THREE.PerspectiveCamera(50, 2, 0.01, 5_000);
  camera.position.set(0, 0, 100);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const controls = { target: new THREE.Vector3(), object: camera as THREE.Camera, update: vi.fn() };
  const gizmo = { setCamera: vi.fn() };
  const engine = Object.create(ThreeEngine.prototype) as ThreeEngine;
  Object.assign(engine, {
    camera, controls, gizmo,
    container: { clientWidth: 800, clientHeight: 400 },
    projection: 'perspective', dirty: false, invalidate: vi.fn(),
  });
  return { engine, controls, gizmo };
}

describe('interactive pixel ratio', () => {
  it('reserves progressively fewer fragments for more expensive shaders', () => {
    expect(interactivePixelRatio(1.5, 200)).toBe(0.35);
    expect(interactivePixelRatio(1.5, 500)).toBe(0.28);
    expect(interactivePixelRatio(1.5, 800)).toBe(0.2);
    expect(interactivePixelRatio(1.5, 950)).toBe(0.15);
  });

  it('never raises a low native pixel ratio', () => {
    expect(interactivePixelRatio(0.15, 800)).toBe(0.15);
  });
});

describe('viewport invalidation filtering', () => {
  it('does not redraw the SDF for UI-only hover and measurement writes', () => {
    const previous = useViewportStore.getState();
    expect(viewportChangeAffectsCanvas(
      { ...previous, hoveredNodeId: 'box-1', hoverSource: 'ui' },
      previous,
    )).toBe(false);
    expect(viewportChangeAffectsCanvas(
      { ...previous, measurementPrecision: previous.measurementPrecision + 1 },
      previous,
    )).toBe(false);
  });

  it('redraws for clipping and gizmo changes', () => {
    const previous = useViewportStore.getState();
    expect(viewportChangeAffectsCanvas({ ...previous, clipPosition: previous.clipPosition + 1 }, previous)).toBe(true);
    expect(viewportChangeAffectsCanvas({ ...previous, gizmoMode: 'rotate' }, previous)).toBe(true);
  });
});

describe('screenshot restoration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useModelerStore.setState({ sdfDisplay: null });
  });

  function captureHarness() {
    const { engine, controls } = harness();
    const gizmo = { setVisible: vi.fn(), setCamera: vi.fn() };
    const renderer = {
      getSize: (v: THREE.Vector2) => v.set(800, 400), setSize: vi.fn(),
      getRenderTarget: () => null, setRenderTarget: vi.fn(), autoClear: true,
      domElement: { toBlob: vi.fn() },
    };
    const outlinePass = { render: vi.fn(), resize: vi.fn() };
    Object.assign(engine, { gizmo, renderer, outlinePass, sdfMesh: { update: vi.fn() }, drawRuler: vi.fn() });
    return { engine, controls, gizmo, renderer, outlinePass };
  }

  it.each(['perspective', 'orthographic'] as const)('restores the %s view if a thumbnail fails', (projection) => {
    const { engine, controls, gizmo, renderer, outlinePass } = captureHarness();
    engine.setProjection(projection);
    engine.camera.zoom = 1.75;
    engine.camera.updateProjectionMatrix();
    const camera = engine.camera;
    const saved = camera.toJSON();
    const target = controls.target.clone();
    vi.clearAllMocks();
    useModelerStore.setState({ sdfDisplay: {
      bbMin: [-5, -5, -5], bbMax: [5, 5, 5], glsl: '', paramCount: 0, paramValues: [], textures: [], hasWarn: false,
    } });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      clearRect: vi.fn(), drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValueOnce('data:image/webp;base64,AAA')
      .mockImplementationOnce(() => { throw new Error('Encoding failed'); });

    expect(() => engine.captureMultiView()).toThrow('Encoding failed');
    expect(engine.camera).toBe(camera);
    expect(camera.toJSON()).toEqual(saved);
    expect(controls.target).toEqual(target);
    expect(controls.update).not.toHaveBeenCalled();
    expect(renderer.setSize.mock.calls).toEqual([[256, 256, false], [800, 400, false]]);
    expect(outlinePass.resize).toHaveBeenLastCalledWith(800, 400);
    expect(gizmo.setVisible.mock.calls).toEqual([[false], [true]]);
    expect(engine.invalidate).toHaveBeenCalledTimes(1);
  });

  it('schedules a normal frame with handles without waiting for the PNG callback', () => {
    const { engine, renderer, gizmo } = captureHarness();
    const receive = vi.fn();
    engine.takeScreenshot(receive);
    expect(renderer.domElement.toBlob).toHaveBeenCalledWith(receive);
    expect(renderer.setSize).not.toHaveBeenCalled();
    expect(gizmo.setVisible.mock.calls).toEqual([[false], [true]]);
    expect(engine.invalidate).toHaveBeenCalledTimes(1);
  });
});

describe('ThreeEngine projection switching', () => {
  it('preserves target, direction, and apparent vertical framing round-trip', () => {
    const { engine, controls, gizmo } = harness();
    const perspective = engine.camera as THREE.PerspectiveCamera;
    const beforeHalfHeight = perspective.position.distanceTo(controls.target) * Math.tan(perspective.fov * Math.PI / 360);

    engine.setProjection('orthographic');
    expect(engine.camera).toBeInstanceOf(THREE.OrthographicCamera);
    const orthographic = engine.camera as THREE.OrthographicCamera;
    expect((orthographic.top - orthographic.bottom) / 2 / orthographic.zoom).toBeCloseTo(beforeHalfHeight, 10);
    expect(controls.object).toBe(orthographic);
    expect(gizmo.setCamera).toHaveBeenLastCalledWith(orthographic);

    engine.setProjection('perspective');
    expect(engine.camera).toBeInstanceOf(THREE.PerspectiveCamera);
    const restored = engine.camera as THREE.PerspectiveCamera;
    const afterHalfHeight = restored.position.distanceTo(controls.target) * Math.tan(restored.fov * Math.PI / 360);
    expect(afterHalfHeight).toBeCloseTo(beforeHalfHeight, 10);
    expect(restored.position.clone().sub(controls.target).normalize().toArray()).toEqual([0, 0, 1]);
  });

  it('frames bounds by changing the orthographic frustum', () => {
    const { engine } = harness();
    engine.setProjection('orthographic');
    const camera = engine.camera as THREE.OrthographicCamera;
    const previousHeight = camera.top - camera.bottom;

    (engine as unknown as { applyStandardView: (view: string, bounds: { min: [number, number, number]; max: [number, number, number] }) => void })
      .applyStandardView('front', { min: [-5, -10, -15], max: [5, 10, 15] });

    expect(camera.top - camera.bottom).not.toBe(previousHeight);
    expect(camera.top - camera.bottom).toBeCloseTo(Math.hypot(10, 20, 30) * 1.1, 10);
    expect(camera.right - camera.left).toBeCloseTo((camera.top - camera.bottom) * 2, 10);
  });

  it('captures and restores camera, projection, framing, and clipping exactly', () => {
    const { engine, controls } = harness();
    useViewportStore.setState({ clipEnabled: true, clipAxis: 'x', clipPosition: 7, clipFlip: true });
    const saved = engine.captureNamedView('Inspection');

    engine.setProjection('orthographic');
    engine.camera.position.set(20, 30, 40);
    controls.target.set(1, 2, 3);
    useViewportStore.setState({ clipEnabled: false, clipAxis: 'y', clipPosition: 0, clipFlip: false });
    engine.applyNamedView(saved);

    expect(engine.camera).toBeInstanceOf(THREE.PerspectiveCamera);
    expect(engine.camera.position.toArray()).toEqual(saved.position);
    expect(controls.target.toArray()).toEqual(saved.target);
    const camera = engine.camera as THREE.PerspectiveCamera;
    const span = 2 * camera.position.distanceTo(controls.target) * Math.tan(camera.fov * Math.PI / 360) / camera.zoom;
    expect(span).toBeCloseTo(saved.verticalSpan, 10);
    expect(useViewportStore.getState()).toMatchObject({ projection: 'perspective', clipEnabled: true, clipAxis: 'x', clipPosition: 7, clipFlip: true });
  });

  it('refuses to capture or apply a camera with undefined roll', () => {
    const { engine, controls } = harness();
    engine.camera.up.set(0, 0, 1);
    expect(() => engine.captureNamedView('Broken')).toThrow(/cannot be saved/);

    engine.camera.up.set(0, 1, 0);
    const valid = engine.captureNamedView('Valid');
    expect(() => engine.applyNamedView({ ...valid, up: [0, 0, -1] })).toThrow(/invalid camera orientation/);
    expect(controls.target.toArray()).toEqual([0, 0, 0]);
  });

  it('eases camera transitions to the exact requested pose and allows replacement mid-flight', () => {
    const { engine, controls } = harness();
    const internals = engine as unknown as {
      transitionCamera: (position: THREE.Vector3, target: THREE.Vector3, up: THREE.Vector3, halfHeight: number | null) => void;
      stepCameraTransition: (now: number) => boolean;
      cameraTransition: { startedAt: number; duration: number } | null;
    };
    internals.transitionCamera(new THREE.Vector3(10, 20, 30), new THREE.Vector3(1, 2, 3), new THREE.Vector3(0, 1, 0), null);
    internals.stepCameraTransition(internals.cameraTransition!.startedAt + 100);
    internals.transitionCamera(new THREE.Vector3(-30, 10, 5), new THREE.Vector3(4, 5, 6), new THREE.Vector3(0, 1, 0), null);
    internals.stepCameraTransition(internals.cameraTransition!.startedAt + internals.cameraTransition!.duration);
    expect(engine.camera.position.toArray()).toEqual([-30, 10, 5]);
    expect(controls.target.toArray()).toEqual([4, 5, 6]);
    expect(internals.cameraTransition).toBeNull();
  });
});
