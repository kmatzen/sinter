# Numerical modeling envelope

Sinter guarantees geometry inside a cube of **±8,192 mm** on each world axis, with a minimum supported physical feature of **0.1 mm** and a maximum composed non-uniform scale ratio of **1,000:1**.

The spatial limit is chosen from float32 behavior, not from an arbitrary UI range. At 8,192 mm the adjacent float32 spacing is 0.0009765625 mm, leaving more than 100 representable steps across the minimum feature. Viewport surface classification, depth picking, clipping, and measurement coordinates therefore use a 0.002 mm boundary tolerance at the edge of the supported region. CPU export evaluates the same normalized operation tree at higher precision.

Every document entry path enforces this contract:

- property edits clamp individual spatial fields and normalize rotations to one equivalent turn;
- current project documents reject values that would require clamping, while legacy documents migrate safely;
- imported mesh vertices outside the cube are rejected;
- worker evaluation checks composed bounds, post-scale feature size, and cumulative anisotropy before viewport generation or export;
- values outside the envelope produce an actionable modeling-envelope error instead of rendering plausible but unreliable geometry.

Angles are canonicalized to `[-180°, 180°)`. Equivalent rotations such as 0°, 360°, and 1,000,080° therefore generate the same CPU field and GPU parameters.

The limit applies to resolved geometry, not merely each input. For example, two individually legal nested translations whose combined result crosses 8,192 mm are rejected. A model can be rescaled or moved nearer the origin to bring it back into the supported envelope.

## Bends

The bend axis follows the length of the material. The direction points toward the center of curvature for a positive angle. Choose two different axes. The central span runs from `origin − extent/2` to `origin + extent/2`. Each straight end continues along the tangent to the arc.

The bend radius is the extent divided by the absolute angle in radians. Leave at least 10% of that radius between the inner edge of the child’s bounding box and the bend center. A cross-section beyond the center also fails this check. Reduce the angle, increase the extent, or move the child away from the center. Angles within the identity tolerance leave the model unchanged.

To move one part inside a bend, choose **Move** in **World** space. The gizmo tracks the selected pivot through the bend. If the pivot lies in the gap between the arms, choose **Object origin**. For group transforms, local axes, rotation or scaling, select the Bend itself or edit the child’s parameters.

Open [Bent spheres](examples/bent-spheres.sinter.json) from Projects to check a 150° bend. Draft STL and 3MF should each reopen as two closed shells measuring about 6 × 31.11 × 6 mm overall.
