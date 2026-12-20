# Modeling with NodeBox-style shapes

Open [the lettering project](examples/lettering.json) in Sinter. Select **Lettering**, type a new word, and press Enter. The letters overlap the plate by 0.5 mm. Change the root operation to Subtract for a shallow engraving.

In a blank project, choose **Shapes → Text**, **Star**, or **Hexagon**. For an existing shape, select it and choose Union, Subtract, or Intersect before adding a palette shape. Subtract uses the destination as the base. Empty inputs take priority. Dragging a complete preset keeps its children together. Moving a shape out of an ordinary sharp union collapses that union in one undo step. Named, grouped, formula-driven or smooth unions and asymmetric operations keep their slots. Complete missing inputs before exporting.

**Preview quality** applies only to the viewport. Auto reduces resolution while moving, Draft also halves the settled pixel ratio, and Full keeps the full pixel ratio. The separate export grid controls mesh sampling.

## JSON input

These are shape constructors for Sinter's JSON tree. Use millimeters and wrap a node in translate, rotate or scale to position it. Rotation uses degrees. Constructors expand during decoding. Save and edit the resulting ordinary nodes. In particular, line endpoints become transform and capsule parameters, and polygon vertices become editable profile points.

| Input kind | Numeric params | Geometry |
| --- | --- | --- |
| rect | width, height, depth | Centered box |
| oval, ellipse | width, height, depth | Ellipsoid with these diameters |
| circle | radius | Sphere |
| line | x1, y1, z1, x2, y2, z2, strokewidth | Round ends centered at both endpoints |
| polygon | sides, radius, depth | Regular polygon with 3–128 sides |
| star | points, outer, inner, depth | 3–128 tips, outer radius greater than inner radius |
| arrow | width, height, depth | Arrow pointing along positive X |
| drawpath | depth | Closed profile from data.profile |
| textpath | size, depth | Vector text from data.text |

Profiles and text extrude symmetrically along Z. For drawpath, data.profile is a JSON string containing a counterclockwise outer loop and clockwise holes. For example, use `{"kind":"drawpath","params":{"depth":3},"data":{"profile":"{\"outer\":[[0,0],[10,0],[0,10]],\"holes\":[]}"}}`. The native profile format supports circular arcs via bulges. Use native extrude for taper, other planes and one-sided extents.

Text uses the Helvetiker Regular outlines bundled with Three.js ([font license](../public/helvetiker-license.txt)). Size scales the font's design units. The actual height depends on the characters. Each node accepts a single line of up to 32 supported characters. Glyph holes use the nonzero winding rule. The project stores the string and font name. Existing imported outlines and legacy placeholder boxes keep their previous representation. Custom fonts, complex script shaping, Python execution, canvas painting, animation and the complete NodeBox API are outside this subset.

## Agent interface

The chat provider can return a single JSON tool request per turn. Up to two local tool calls can precede a final proposal, so a request can use up to three provider calls. Screenshots are opt-in. Each proposal shows the model, selection count, attached image count and tool results. The base tree and named parameters must still match at Apply.

- `{"action":"operators"}` returns supported parameters, defaults, limits and arities.
- `{"action":"inspect","points":[[0,0,0],[4,0,0]]}` checks the original source tree. Include a complete candidate in `tree` to check it without editing. A dedicated worker resolves formulas, validates the modeling envelope, reports conservative bounds and samples up to 32 points. Negative values mean inside. The eight-second deadline limits individual inspections.
- Finish with the existing replace or modify JSON. Only Apply commits the proposed change. A dry run checks the tree submitted for inspection. A later, different proposal needs its own check. Printability still requires export diagnostics.

## Persistence

The editor starts one autosave coordinator. It backs up edits in IndexedDB after a one-second pause with local storage consent. Background sync checks a linked project's dirty snapshot every 30 seconds and on reconnect. It waits for local persistence and checks document generation, account and revision before writing. Explicit cloud saves remain available. A failed local backup pauses automatic upload until a backup succeeds.

Another tab's save can refresh a clean linked document. Edits racing the refresh trigger conflict handling. Dirty documents require conflict resolution. This supports same-browser notifications and provider revisions. It does not merge concurrent edits or maintain a multi-project offline upload queue across restarts. A restored local backup is a local document.

## Performance check

Run `npx tsx bench/text.bench.ts` for a small reproducible CPU benchmark. It samples a 48³ grid and runs marching cubes on “Sinter 3D”. The checksum covers samples, positions and triangle indices. Production export uses additional stages including dual contouring and diagnostics. Benchmark timings do not predict complete export time.

### Branch pruning

Sharp unions and differences can skip expensive right-hand subtrees. After sampling the left operand `a`, the evaluator skips the other operand `b` only when a lower bound proves `b > a` for a union or `b > -a` for a difference. It returns the sampled value of `a`. Using a box distance as the result would change the field seen by modifiers and mesh extraction.

The test uses the largest gap outside a box, accounting for non-uniform scale. Eligible branches include groups of primitives, untapered straight-sided extrusions, transforms, mirrors and patterns. Smooth operations and intersections still evaluate both operands. Unsupported fields can still benefit from pruning further down their tree. The shader uses a higher cost threshold and skips the optimization on branches with live uniforms, so a drag cannot invalidate a baked bound.

Linear and circular patterns restrict the search to nearby copies when the child gives exact exterior distances. Non-uniform scaling can make a farther copy report a smaller value. In that case the CPU and shader check all copies unless a conservative field bound rules one out. Interval evaluation covers every copy because the closest copy can vary across a cell.

Tapered extrusions need extra room when a modifier samples a nonzero field level. The bounds account for the slope without changing the extrusion itself. For rounds, offsets and shells, the evaluators correct distances before combining sharp union operands or clipping drafted walls at their caps.

- `npx tsx bench/pruning.bench.ts` times grid sampling and marching cubes on 16 separated profiles and a sphere control. Compare the checksums and median timings across revisions.
- After installing Playwright Chromium, `npx tsx bench/pruning-render.bench.ts` compares static and exhaustive ray marching for eight profiles. It checks an 8-bit depth image and interleaves timed draws including readback. This measures SwiftShader on the host CPU. Hardware results depend on branch divergence, scene layout and driver.

### Spatial grouping for large unions

For sharp unions with at least eight bounded operands and enough work to amortize traversal, Sinter builds a bounding volume hierarchy (BVH). This is an evaluation plan. It leaves the editor tree, selection paths and undo history intact. A smooth blend, transform or difference remains a single operand. Parts without a proven distance bound are always evaluated.

The CPU caches the plan by immutable node identity. It visits the nearer group first and skips the other when its lower bound exceeds the best sampled value. If the sample lies inside both boxes, both groups can still contribute negative distances. Each group uses the largest scale correction of its members.

The viewport emits spatially grouped shader blocks for static parts of intermediate complexity. Live operands stay outside the hierarchy to allow uniform-only edits. Cheap primitives and individually expensive profiles keep their previous shader path because the added branches can slow those scenes down.

Run `npx tsx bench/pruning-render.bench.ts --bvh` to compare grouped and exhaustive rendering on 32 interleaved eight-edge profiles. Both paths use the same outline loops. The benchmark verifies matching depth pixels before timing. The CPU benchmark above exercises the BVH on both assemblies.

## Visual regression checks

Run from the repository root after `npm ci` on Linux.

```sh
npx playwright install chromium
npx playwright test --project=golden --workers=1
npx playwright test --project=chromium e2e/gizmo.spec.ts --workers=1
```

The golden project uses Chromium with SwiftShader. It checks solid profiles, glyph counters, both lettering examples, the desktop editor, phone drawers, transform handles, tree repair, export preflight and review prompts. The proposal and conflict screenshots use local fixtures. The gizmo interaction tests drag a visible handle with no warm-up click and check the resulting model and undo history.

Inspect the expected, actual and difference images under `test-results/` on failure. For intentional changes, rerun the affected spec with `--update-snapshots=changed`, review each changed PNG in `e2e/golden-snapshots/` and rerun without the update flag.
