# Loom and HMR Studio implementation handoff

**Build the solo pom-pom mirror first.** Start the Loom visual work with a deterministic animated mesh. Develop HMR Studio in parallel with its existing feed, then swap the Loom input adapter at integration. The multiplayer prototypes can use tracked wrists and pelvis as soon as those are ready. The pom-pom scene and its lighting are a separate deliverable.

| Workstream | What to open | What it delivers |
|---|---|---|
| Loom visuals | [LOOM-POM-POM.md](LOOM-POM-POM.md) and [HMR-INPUT.md](HMR-INPUT.md) | A runnable Loom scene, groom, GPU simulation, studio lighting, animated fixture, operator toggle and captured review clips. |
| HMR Studio and integration | [HMR-INPUT.md](HMR-INPUT.md) | One- and two-person source data normalized into Loom's existing input conventions, with a replay or inspection view to verify tracking and floor alignment. |
| Multiplayer | [TWO-PLAYER.md](TWO-PLAYER.md) | A shared-screen virtual blade game and alternative formats, with a low-cost prototype and room playtests before production art. |
| Earlier installation concepts | [INSTALLATION-CONCEPTS.md](INSTALLATION-CONCEPTS.md) | Follow-up concepts for body painting, frozen poses and creature retargeting. |

## Sequence and acceptance

| Phase | Work | Evidence to advance |
|---|---|---|
| 1A · Loom visual baseline | Start immediately. Drive the real groom and renderer from a rigged, stable-topology humanoid fixture and a repeatable motion loop. Put shedding and regrowth on an operator control. | Full-body stills and a clip showing a turn, hard stop, crouch and coat transition. The authored look runs at the target output size at 30 FPS or better with the fixture. |
| 1B · HMR Studio | Run alongside 1A. Inspect the existing stream and expose the data needed by the adapter. Verify live floor, one- and two-person identity and per-person cadence. | A short inspection or replay covering entry, turn, crouch, loss and re-entry. Confirm transforms, timestamps and topology against the source before integration. |
| 2 · Live solo mirror | Swap the fixture for the live adapter. Add the palms-together gesture and tune simulated motion against live data. Profile with all capture, HMR, depth and Loom workloads active. | Same look as the approved baseline under live motion. Pass the output-scale image review, gesture test and 10-minute full-pipeline performance test in the Loom brief. |
| 3 · Two-player room prototype | The game loop can start with two fixture inputs during Phase 1. Once stable live joints are available, playtest it in separate side-by-side player zones. | Players can identify their avatar, understand a point and rematch while facing the display. Verify both live tracks and the full-pipeline 30 FPS gate for the selected scene. |
| 4 · Multiplayer production | Develop the winning prototype's art. Trial two pom-pom bodies or shared painting if chosen. Evaluate split screen only for a mechanic that needs two viewpoints. | Re-run the visual and live performance gates with both tracks, production effects and the final number of views. |

**Send to the Loom agent**

> Implement Phase 1A using LOOM-POM-POM.md and HMR-INPUT.md. Start with a deterministic skinned humanoid fixture inside Loom. Build the production groom, follow-through, lighting and operator toggle now. Keep the fixture replaceable at the input boundary and use Loom's existing scene and GPU conventions. Include stills and a short clip at the intended output size plus frame timings. Label those numbers as fixture results. HMR Studio integration comes in Phase 2.

30 FPS applies at the final output size and approved look. Profile full capture, tracking and rendering together for every live configuration that ships. Record separate results for fixture, live solo and live two-person runs.
