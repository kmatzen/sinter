import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

/**
 * Golden-image tests for the viewport (#84).
 *
 * The existing suites all check *values*. `sdf-parity` diffs the emitted GLSL's
 * distance field against the TypeScript evaluator, `properties`/`invariants`
 * check algebraic laws, `dualContour` checks meshing. None of them can see a
 * regression in something that never becomes a distance: the normal estimate,
 * the lighting, the `hasWarn` highlight, the outline pass. Those only exist as
 * pixels, so a pixel is what tests them.
 *
 * ## Why this is not brittle
 *
 * #52's objection to golden images was that they vary across GPUs and driver
 * versions. That is true of *whatever GPU happens to be present*, so this suite
 * does not use one. The `golden` project in playwright.config.ts pins rendering
 * to SwiftShader — Chromium's software rasteriser, shipped inside the pinned
 * Playwright browser build — on every machine, so a developer's Mac and the CI
 * runner execute the same rasteriser rather than two different vendors'
 * drivers. What remains is arithmetic differences between CPU architectures,
 * which the per-pixel threshold below absorbs.
 *
 * ## What the reference images mean
 *
 * They are a change detector, not a proof: they say the viewport renders what
 * it rendered when the image was accepted. That is precisely the guarantee the
 * shader work in #89 needs — items 4-6 there rewrite normals, step size and the
 * hit threshold, and "did the image change?" is otherwise a human judgement
 * made once per change.
 *
 * When a change is *meant* to alter the image, regenerate with
 * `npx playwright test --project=golden --update-snapshots` and review the diff
 * as part of the change. Accepting a new image without looking at it defeats
 * the entire suite.
 */

const node = (kind: string, params: Record<string, number>, children: unknown[] = []) => ({
  id: `${kind}-${Object.keys(params).join('-')}-${children.length}`,
  kind,
  label: kind,
  params,
  children,
  enabled: true,
});

/**
 * Scenes, each chosen for a shading path rather than for looking interesting.
 *
 * `camera` is a fixed elevation/azimuth in degrees. Distance is derived from
 * the evaluated bounding box so a scene can be resized without re-framing it.
 */
const SCENES: { name: string; tree: unknown; camera: { el: number; az: number }; why: string }[] = [
  {
    name: 'sphere',
    why: 'Smooth curvature everywhere: the purest test of calcNormal and the diffuse/specular terms.',
    tree: node('sphere', { radius: 30 }),
    camera: { el: 20, az: 35 },
  },
  {
    name: 'box-minus-sphere',
    why: 'A max()-based boolean puts a hard crease through the normal estimate, where central differences are least well behaved.',
    tree: node('subtract', { smooth: 0 }, [
      node('box', { width: 60, height: 60, depth: 60 }),
      node('translate', { x: 20, y: 20, z: 20 }, [node('sphere', { radius: 28 })]),
    ]),
    camera: { el: 25, az: 40 },
  },
  {
    name: 'smooth-union',
    why: 'The smooth-min blend region is a shallow gradient the marcher crosses slowly — sensitive to step size and hit threshold together.',
    tree: node('union', { smooth: 12 }, [
      node('box', { width: 50, height: 20, depth: 50 }),
      node('translate', { x: 0, y: 22, z: 0 }, [node('sphere', { radius: 20 })]),
    ]),
    camera: { el: 18, az: 30 },
  },
  {
    name: 'linear-pattern',
    why: 'Repeated geometry with silhouette edges between copies: what the outline pass and any bbox early-out change first.',
    tree: node('linearPattern', { axisX: 1, axisY: 0, axisZ: 0, count: 5, spacing: 18 }, [
      node('translate', { x: -36, y: 0, z: 0 }, [node('cylinder', { radius: 6, height: 40 })]),
    ]),
    camera: { el: 22, az: 25 },
  },
  {
    name: 'steep-bend',
    why: 'Both ends of the 150° bend must reach the same height where their tangent regions overlap.',
    tree: node('bend', { axis: 0, direction: 1, angle: 150, origin: 0, extent: 25 }, [
      node('box', { width: 78, height: 6, depth: 10 }),
    ]),
    camera: { el: 20, az: 75 },
  },
  {
    name: 'thin-shell',
    why: 'A thin wall is where an over-relaxed march overshoots and a hit threshold keyed to the wrong quantity punches holes.',
    tree: node('shell', { thickness: 2 }, [node('box', { width: 60, height: 40, depth: 60 })]),
    camera: { el: 30, az: 45 },
  },
];

/** See marcher-grazing.spec.ts: SwiftShader on a shared runner is slow to start. */
const PRECONDITION_TIMEOUT = 90_000;

/**
 * Render size. Small on purpose — software rendering a sphere tracer is the
 * expensive part of this suite, and a change to normals or lighting shows up in
 * every pixel rather than in a few, so resolution buys nothing here.
 */
const SIZE = 192;

async function enterModeler(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('sinter_launched', '1');
    localStorage.setItem('sinter_cookie_consent', 'accepted');
  });
  await page.goto('/app', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-testid="modeler-app"]')).toBeVisible({ timeout: PRECONDITION_TIMEOUT });
  await page.waitForFunction(() => typeof (window as any).__ENGINE_REF__ !== 'undefined', null, {
    timeout: PRECONDITION_TIMEOUT,
  });
}

/**
 * Set the tree, frame it from a fixed angle, render one frame, and return the
 * canvas as a PNG.
 *
 * Deliberately drives `sdfMesh.update()` and `outlinePass.render()` directly
 * rather than waiting on the animation loop: the frame under test is then a
 * single known render rather than whichever one the scheduler happened to
 * produce. That property has to survive #89's move to on-demand rendering,
 * which is part of what this suite is for.
 */
async function renderScene(page: Page, tree: unknown, camera: { el: number; az: number }, pixelKey?: string): Promise<Buffer> {
  await page.evaluate((t) => (window as any).__MODELER_STORE__.setTree(t), tree);
  await page.waitForFunction(
    () => {
      const s = (window as any).__MODELER_STORE__;
      // OrbitControls can observe the previous scene's camera move one frame
      // later. Never baseline the reduced-quality interaction shader.
      return !!s?.sdfDisplay && s.evaluatedTree === s.tree && !s.evaluating &&
        !(window as any).__ENGINE_REF__.isInteractionActive();
    },
    null,
    { timeout: PRECONDITION_TIMEOUT },
  );

  const dataUrl = await page.evaluate(
    async ({ cam, size, pixelKey }) => {
      const eng = (window as any).__ENGINE_REF__;
      const disp = (window as any).__MODELER_STORE__.sdfDisplay;
      const [minX, minY, minZ] = disp.bbMin as number[];
      const [maxX, maxY, maxZ] = disp.bbMax as number[];
      const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
      const dx = maxX - minX, dy = maxY - minY, dz = maxZ - minZ;
      const dist = (Math.sqrt(dx * dx + dy * dy + dz * dz) / 2) * 2.2;

      // The gizmo follows the selection and the grid follows the camera; both
      // would put non-deterministic pixels in a reference image.
      eng.gizmo.setVisible(false);
      eng.renderer.setPixelRatio(1);
      eng.renderer.setSize(size, size);
      eng.outlinePass.resize(size, size);
      eng.camera.aspect = 1;
      eng.camera.updateProjectionMatrix();

      const er = (cam.el * Math.PI) / 180, ar = (cam.az * Math.PI) / 180;
      eng.camera.position.set(
        cx + dist * Math.cos(er) * Math.cos(ar),
        cy + dist * Math.sin(er),
        cz + dist * Math.cos(er) * Math.sin(ar),
      );
      eng.camera.lookAt(cx, cy, cz);
      eng.camera.updateMatrixWorld();
      eng.sdfMesh.update();
      eng.outlinePass.render();
      const error = (window as any).__MODELER_STORE__.error;
      if (error) throw new Error(error);

      // Copied through a 2D canvas so the read is independent of whether the
      // WebGL context preserves its drawing buffer — #89 item 9 proposes
      // turning `preserveDrawingBuffer` off, and this suite must not be what
      // stops that.
      const probe = document.createElement('canvas');
      probe.width = size;
      probe.height = size;
      const ctx = probe.getContext('2d', { willReadFrequently: true })!;
      ctx.drawImage(eng.renderer.domElement, 0, 0, size, size);
      if (pixelKey) {
        const rgba = ctx.getImageData(0, 0, size, size).data;
        if (!rgba.some((v, i) => v !== rgba[i % 4])) throw new Error('Empty viewport');
        (window as any)[pixelKey] = Array.from(rgba);
      }
      const png = probe.toDataURL('image/png');
      // Synchronize the orbit target before the next scene's wait starts.
      eng.controls.target.set(cx, cy, cz);
      eng.controls.update();
      return png;
    },
    { cam: camera, size: SIZE, pixelKey },
  );

  return Buffer.from(dataUrl.split(',')[1], 'base64');
}

test.describe('Viewport golden images', () => {
  // Software-rendering the sphere tracer for each scene.
  test.slow();

  test('renders the reference scenes unchanged', async ({ page }) => {
    await enterModeler(page);

    for (const scene of SCENES) {
      const png = await renderScene(page, scene.tree, scene.camera);
      // Per-pixel `threshold` absorbs the last-bit arithmetic differences
      // between CPU architectures running the same rasteriser; the ratio cap
      // is what actually holds the line, and 1% of a 192x192 frame is 368
      // pixels — far below any real shading change, which moves the whole
      // silhouette or the whole surface.
      expect(png, scene.why).toMatchSnapshot(`${scene.name}.png`, {
        threshold: 0.08,
        maxDiffPixelRatio: 0.01,
      });
    }
  });

  test('a flush cutter opens the plate in both the preview and pick buffer', async ({ page }) => {
    await enterModeler(page);
    const plate = (height: number) => node('subtract', { smooth: 0 }, [
      node('box', { width: 50, height: 30, depth: 50 }),
      node('cylinder', { radius: 15, height }),
    ]);
    const top = { el: 90, az: 0 };
    const depth = () => page.evaluate(async () => {
      const pass = (window as any).__ENGINE_REF__.outlinePass;
      return { center: await pass.readDepthAt(0.5, 0.5), rim: await pass.readDepthAt(0.72, 0.5) };
    });
    const png = await renderScene(page, plate(30), top);
    const open = await depth();
    expect(open.center).toBeGreaterThanOrEqual(1 - 1e-6);
    expect(open.rim).toBeLessThan(1 - 1e-6);

    // A slightly shorter cutter leaves a genuine 0.05 mm skin on each side.
    // A blanket rule rejecting subpixel surfaces would lose it.
    await renderScene(page, plate(29.9), top);
    expect((await depth()).center).toBeLessThan(1 - 1e-6);
    await renderScene(page, node('scale', { x: 0.1, y: 0.1, z: 0.1 }, [plate(30)]), top);
    expect((await depth()).center).toBeGreaterThanOrEqual(1 - 1e-6);
    expect(png).toMatchSnapshot('flush-cutter.png', { threshold: 0.08, maxDiffPixelRatio: 0.005 });
  });

  /**
   * The highlight that marks a subtree the evaluator flagged. It is drawn by a
   * separate `sdfWarn` function compiled into the fragment shader, so it is
   * invisible to every value-level test — a regression here would ship.
   */
  test('renders the warn highlight unchanged', async ({ page }) => {
    await enterModeler(page);

    // A boolean missing its second operand is what sets `warn`. It has to be
    // nested rather than the root: codegen skips the highlight entirely when
    // the whole shape is incomplete, since there would be nothing to contrast
    // the highlight against.
    const incomplete = node('union', { smooth: 0 }, [
      node('sphere', { radius: 22 }),
      node('subtract', { smooth: 0 }, [
        node('translate', { x: 26, y: 0, z: 0 }, [node('box', { width: 30, height: 30, depth: 30 })]),
      ]),
    ]);
    const png = await renderScene(page, incomplete, { el: 20, az: 35 });
    expect(
      await page.evaluate(() => (window as any).__MODELER_STORE__?.sdfDisplay?.hasWarn),
      'the scene must actually be flagged, or this asserts on an ordinary render',
    ).toBe(true);
    expect(png).toMatchSnapshot('warn-highlight.png', {
      threshold: 0.08,
      maxDiffPixelRatio: 0.004,
    });
  });
});

/**
 * The marcher's hit threshold must depend on the geometry, not on where the
 * geometry happens to sit.
 *
 * It used to be `length(u_cameraPos) * 0.00005` — the camera's distance from
 * the world *origin*, a quantity no ray-surface intersection depends on. It is
 * now half a pixel at the marched distance, which is what actually bounds how
 * finely there is any point resolving.
 *
 * **This test passes under the old formulation too, and that is worth stating
 * plainly.** The old threshold was wrong in kind but conservative in practice:
 * even at a 700mm offset it stayed well under a pixel, so it wasted march
 * steps rather than producing a wrong image. I checked at a 28-metre offset as
 * well and the image still held, because a sphere's normal is radial and
 * barely moves when the march stops slightly short. So this is a regression
 * guard on a property that must keep holding, not a demonstration of a defect
 * being fixed — the defect was step count.
 *
 * It is not a stored reference image: both sides are rendered in the same run
 * and compared to each other, so it asserts the invariance directly rather
 * than asserting that today's output matches a file.
 */
test.describe('Viewport rendering is translation-invariant', () => {
  test.slow();

  test('renders a model the same wherever it sits in world space', async ({ page }) => {
    await enterModeler(page);

    const sphere = node('sphere', { radius: 30 });
    const shifted = node('translate', { x: 500, y: -300, z: 400 }, [node('sphere', { radius: 30 })]);
    const camera = { el: 20, az: 35 };

    await renderScene(page, sphere, camera, '__PX_ORIGIN__');
    await renderScene(page, shifted, camera, '__PX_SHIFTED__');

    const diff = await page.evaluate(() => {
      const a = (window as any).__PX_ORIGIN__ as number[];
      const b = (window as any).__PX_SHIFTED__ as number[];
      let differing = 0;
      for (let i = 0; i < a.length; i += 4) {
        // Any channel off by more than a rounding step counts.
        if (
          Math.abs(a[i] - b[i]) > 4 ||
          Math.abs(a[i + 1] - b[i + 1]) > 4 ||
          Math.abs(a[i + 2] - b[i + 2]) > 4 ||
          Math.abs(a[i + 3] - b[i + 3]) > 4
        ) differing++;
      }
      return differing / (a.length / 4);
    });

    // The camera sits 500-700mm further from the origin in the shifted case,
    // so float32 precision in the ray origin moves a few silhouette pixels.
    // The defect this guards against moved far more than that: a tenfold
    // change in the hit threshold shifts the whole surface.
    expect(diff).toBeLessThan(0.01);
  });
});

// Feed the public JSON constructors through the same decoder as imports and chat.
// Distinct cameras expose the caps and side walls as well as the face outlines.
const text = (value: string) => ({ kind: 'textpath', params: { size: 14, depth: 4 }, data: { text: value } });
const profile = {
  outer: [[-16,-12],[16,-12],[16,12],[-16,12]],
  holes: [[[-6,-5],[-6,5],[6,5],[6,-5]]],
};
const dimensions = { width: 30, height: 18, depth: 9 };
const badge = JSON.parse(readFileSync(new URL('../docs/examples/lettering.json', import.meta.url), 'utf8'));
const constructors = {
  solids: {
    rect: { kind: 'rect', params: dimensions },
    oval: { kind: 'oval', params: dimensions },
    circle: { kind: 'circle', params: { radius: 10 } },
    line: { kind: 'line', params: { x1: -10, y1: -8, z1: 2, x2: 16, y2: 10, z2: -7, strokewidth: 6 } },
    star: { kind: 'star', params: { points: 5, inner: 7, outer: 16, depth: 5 } },
    polygon: { kind: 'polygon', params: { sides: 6, radius: 14, depth: 6 } },
    arrow: { kind: 'arrow', params: dimensions },
    'profile-hole': { kind: 'drawpath', params: { depth: 5 }, data: { profile: JSON.stringify(profile) } },
  },
  lettering: {
    'curved-counter': text('O'),
    'mixed-contours': text('A8'),
    'raised-badge': badge.tree,
    'engraved-badge': { ...badge.tree, kind: 'subtract' },
  },
};

for (const [group, scenes] of Object.entries(constructors)) {
  test('NodeBox ' + group + ' retain their silhouettes and shading', async ({ page }) => {
    test.slow();
    await enterModeler(page);
    for (const [name, input] of Object.entries(scenes)) {
      const tree = await page.evaluate(async raw => {
        const { decodeTree } = await import('/src/types/documentDecoder.ts');
        return decodeTree(raw, { repairMissingIds: true });
      }, input);
      const png = await renderScene(page, tree, { el: 18, az: 63 });
      expect.soft(png, name).toMatchSnapshot('nodebox-' + name + '.png', {
        threshold: 0.08, maxDiffPixelRatio: 0.005,
      });
    }
  });
}
