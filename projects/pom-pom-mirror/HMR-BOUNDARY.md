# Pom-pom mirror: the input boundary with HMR Studio

What Loom consumes, what HMR Studio provides today, and what each transport costs.
The brief for this boundary is [handoff/HMR-INPUT.md](handoff/HMR-INPUT.md).

## The boundary

Per body and per sample, Loom needs:

- posed vertices in stage space, in a fixed vertex order
- joints in stage space, from the same sample as the vertices
- a tracking id, a sample time and a signal for a discontinuity

Once per topology, Loom needs the triangles and a reference (rest) mesh to sample the roots from.

Loom samples the roots by triangle area on the reference mesh and rebinds them when the topology
changes. The number of roots does not depend on the number of vertices, so the fixture and the live
body can have different topologies.

## Why posed vertices and not the rig stream (2026-12-01)

Hair needs a posed surface: the roots sit on triangles. The pushed rig stream carries parameters only
(`mhrParams[204]`, `shapeParams[45]`). They become a surface only through the MHR body model
(`mhr-body.onnx`: shape blend, pose correctives, skinning). Loom would have to port that decoder to WGSL
or run it as a second inference in the render process. That is large engine work, it competes with the
groom for the GPU, and it repeats what HMR Studio already does in about 10 ms.

The rig stream also carries no joints. Collision capsules, the palms-together gesture and the blade game
need stage-space joints, and today those exist only in the pulled binary frame.

## What HMR Studio provides, read on 2026-12-01

The repository had no commits on that day and everything in it was in flight. Check again before
relying on any line here.

- Body model: MHR (InstantHMR). Fixed topology, 18,439 vertices, 36,874 triangles, 70 joints.
- Service: `ws://host:8785/bridge`, plus `/healthz` and `/api/status` over HTTP.
- Pushed rig JSON (`rig-subscribe`): `frameId`, `ts`, the floor, and per person `trackId`, `score`,
  `root`, `rootFloor`, `footLocked`, `mhrParams[204]`, `shapeParams[45]`. No vertices and no joints.
- Pulled binary frame (`depth-step`): per person `joints2d` 70 x 2, `joints3d` 70 x 3 and
  `vertices` 18,439 x 3 as 32-bit floats; `frameId` and `ts` in its header since 46fcb84.
- The triangles arrive once, in the answer to a `model` request.
- Stage frame `studio-y-up`: right, up, minus forward, with the floor at y = 0. Grounding and foot lock
  are applied on the server, once, to the root, the joints and the vertices together.
- Up to two people by default. Ids come from ByteTrack.

## Not yet provided

Against [handoff/HMR-INPUT.md](handoff/HMR-INPUT.md):

1. A **pushed** frame that carries the vertices and the joints. Since hmr-studio 46fcb84 (2026-12-01, asked
   for by Loom) the pulled mesh frame's header carries `frameId` (steps by 1) and `ts` (the source's own
   clock in seconds: replay time on a replay, so Loom uses its differences, never its absolute value).
2. The rest-pose vertices as a reference mesh, and a topology key.
3. A discontinuity or generation signal, and a stale or held flag.
4. A monotonic capture clock. Today `ts` is wall clock, receive time or replay time, depending on the
   source.
5. An explicit pelvis, hand orientation, and a confidence per joint.
6. A recording that carries meshes, and a capture with two bodies.

## Transport costs

These numbers are arithmetic. None of them is measured.

| Transport | Per frame and person | At 30 Hz | Note |
|---|---|---|---|
| Vertices, 32-bit float | 221 KB | 6.6 MB/s | Nothing on loopback or a wire. Heavy on Wi-Fi. **The choice for now.** |
| Vertices, float16, absolute stage positions | 110 KB | 3.3 MB/s | Not usable, see below. |
| Vertices, int16, relative to the root | 110 KB | 3.3 MB/s | Steps of 0.04 mm in a box of plus or minus 1.28 m. The root itself travels as 32-bit floats. |
| Joint matrices, skinning in Loom | about 6 KB | about 180 KB/s | The answer for wireless. Loses the pose correctives, which the fur hides. Needs stock live skinning in Loom (SPEC row T1584b, open). |

**Why float16 on absolute positions fails.** A 16-bit float has 11 bits of precision: steps of 0.5 mm
between 0.5 and 1 m, 1 mm between 1 and 2 m, 2 mm between 2 and 4 m, 4 mm between 4 and 8 m. A person
3 m from the origin moves in steps of 2 mm. A still picture hides that under the fur. The simulation
does not: it reads velocity from the difference between two positions, and 2 mm over 33 ms is about
6 cm/s of false velocity at every root. The coat trembles at rest, which the brief names as a failure.

Positions relative to the person's root stay inside about 1 m, where float16 steps are 0.5 to 1 mm at
the hands and feet. That is usable. int16 over a fixed box is 25 times finer there for the same size and
is simpler to decode in a shader.

Whatever the transport, the groom does not change: the boundary stays a posed vertex buffer plus joints.

Loom has no node today that takes a live vertex buffer from another process. That node is Phase 2
engine work, and its upload path has not been measured.

## Loom's consumer (2026-12-01)

Body Mesh In (`bodyMeshIn`, SPEC T1891b, T1922b) pulls frames, stamps them against the source cadence and
plays them out from a buffer two sample periods (about 67 ms) behind, blended between the two samples
around each presented frame. Measured against the replay: 30 samples a second, 222 KB each; HMR's compute
goes from about 7 to 12 ms a frame once a client pulls meshes.
