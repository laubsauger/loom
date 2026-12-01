# Shared input for the Loom fixture and HMR Studio

This describes what Loom needs at the adapter boundary. Implement it with the current Loom types, streams and GPU resources where possible. Map the existing wire format in the Studio adapter.

## Agree on these fields early

| Content | Required meaning |
|---|---|
| Source time | Monotonic capture/sample time and sequence or equivalent. Define how to map source time to the presentation clock, including across machines if applicable. Retain the source time through smoothing. |
| Body identity | Opaque stable tracking ID for each body, plus visibility/validity and a generation or discontinuity signal for restarts, track replacement and mesh resets. Player color and lane selection are presentation/game state over these IDs. |
| Calibration | Stage axes, handedness, units, floor plane and camera-to-stage transform. Document source and stage conventions, where height and foot locking are applied, and whether positions are already transformed. Apply calibration once. Keep mirroring in the presentation/input policy. |
| Pose | Stage-space pelvis, shoulders, elbows and wrists for game controls. Give hand orientation, finger pose, feet and confidences where the source exposes them. Distinguish stale or absent data from a valid zero or held value. Use the same sample or mapped time for joints and surface. |
| Surface | A stable topology key, indexed triangles and matching posed vertices or an equivalent GPU-resident view. Supply the matching reference mesh for initial sampling. Normals and part masks can be supplied or derived in Loom. Guarantee vertex order within a topology generation. Rebind the groom on a topology change. |
| Floor contact and resets | Expose existing floor-lock/contact metadata where available. Signal teleports, recalibration, re-identification and resumed tracking so Loom can clear velocities and game contacts before accepting new motion. |

The mesh path powers strand roots, paint, and posed sculptures. Wrist-driven virtual props can consume joints alone. Keep the two paths callable from the same scene without duplicating tracking or decoding, and avoid moving GPU-resident data back to the CPU just to attach hair.

## Fixtures and live adapter

- **Loom fixture.** Produce the same boundary values from a rigged humanoid and flat stage. Include stable IDs, timestamps, topology, animated joints and posed surfaces. Two offset instances check the two-body paths. Simulate a hold, dropout, frame skip and discontinuity. Provide a control for coat toggling while gesture data is unavailable.
- **HMR Studio.** Observe actual stream data before adding fields. If the stream provides posed vertices, retain their index ordering and use its topology or the matching model topology. If it provides parameters, reuse the existing decoder. Keep raw cadence, clock mapping and calibration observable. Align the debug mesh and joints to the studio floor before comparing render behavior.
- **Loom live adapter.** Match samples in time, keep queues bounded and prefer recent usable input under load. Interpolate within each ID and topology generation. Keep the last good pose briefly for visuals, then fade or pause. Disable new gesture and gameplay events during invalid input. Reset the groom and the previous collider pose after a discontinuity so it cannot produce a fake swing or score.

## Integration check

Swap fixture and live inputs using the existing scene or operator workflow. Inspect a still stance, turn, overhead sweep, crossover, crouch and restart. In the two-body check, have one person leave and a new person enter. Verify the remaining person's color, scene state and track stay stable. Confirm the new person cannot inherit another person's pose history or points.

Record source cadence per ID, source age and dropped samples alongside presentation timings. When the pipelines run on separate machines, validate clock alignment or measure end-to-end delay with a camera. Pair every reported result with output resolution, GPU/power settings, active people and render views.
