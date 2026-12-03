# Direction (owner, pasted 2026-12-03)

The owner's text, kept as pasted, then how the file stands against it. These are reference
aesthetics, not final designs: the pictures come from trying them with the performer.

## The owner's text

### More interesting areas of experimentation

Focus on directions that go beyond improving tracking accuracy.

- **Temporal composition.** Different parts of the image exist in different moments of
  time. The performer can interact with the accumulated visual history of her own movements.
- **Material transformation.** A persistent simulated substance changes between liquid,
  solid, elastic, particulate and combustible states without resetting between effects.
- **Spatial detachment.** Imagery initially adheres precisely to the performer, then
  gradually escapes into the surrounding environment, acquiring independent behaviour.
- **Extended body.** Treating the silk and performer as a continuous organism. Fabric
  becomes an extension of anatomy rather than an object that needs to be segmented out.
- **Contradictory physics.** The computational world deliberately contradicts the physical
  one. Falling generates upward movement, stillness creates growth, and physical effort
  produces apparent weightlessness.

### Reactive against expressive

A conventional interactive system: movement → visual response.

Proposed: movement → material state → evolving simulation → live artistic intervention.

A gesture does not trigger an effect. It changes the state of an ongoing visual world. The
performer deposits material through movement. That material continues evolving. The
operator can then increase its viscosity, reverse gravity, introduce combustion or freeze
it in time. Later movements interact with the material already present. This gives
continuity across the whole performance instead of a succession of reactive shaders.

### Proposed visual material library

A collection of simulated materials, each with its own rules and relation to movement.

| | Material | Foreground | Background | Motion |
| --- | --- | --- | --- | --- |
| 01 | Combustion: burning outlines, glowing edges, ash, erosion; the body ignites from its own movement | Burning contour and internal texture | Detached embers, slowly fading traces | Acceleration, sudden release, velocity |
| 02 | Viscosity: goopy, elastic, almost biological; movement stretches the visual body and pulls material off it | Fluid surface deformation | Detached droplets, suspended masses | Direction, continuity, changes in posture |
| 03 | Tension: threads, filaments, elastic connections between parts of the body and the space | Lines following body and fabric contours | Larger networks responding to extension | Stretching, rotation, body extension |
| 04 | Persistence: previous moments are kept, sculptures of movement through time | Delayed and displaced body contours | Accumulated silhouettes and trajectories | Repetition, direction, spatial displacement |
| 05 | Growth: biological patterns grow across body and silk and colonise the space | Cellular structures, branching veins, membranes | Slowly expanding organic networks | Stillness, sustained gestures, duration |
| 06 | Gravity: the body attracts or repels; its position changes matter across the stage | Local particle accumulation | Orbital fields, vortices, falling material | Vertical position, rotation, momentum |
| 07 | Resonance: subtle waves and vibrations connect sound with movement | Pulsating contours, surface vibrations | Slowly travelling interference patterns | Micro-movements, breathing, voice, musical dynamics |

## Where `dancer-mapping-41` stands against it (written by the agent, 2026-12-03)

What the file is today: a tracker (depth to mask), a set of room looks and a set of fire
looks, chosen by preset banks. Each look is its own shader with its own state. That is the
"succession of reactive shaders" the text argues against, with three exceptions that
already behave like a world: the fire (heat and smoke in a fluid that persists), the smoke
and wake the performer leaves (`wgsl_smoke`, read by several looks), and the learned room.

| Idea | Have | Missing |
| --- | --- | --- |
| Combustion | Fire looks on a persistent fluid; `corona` sheds off the outline | Ignition from acceleration (fire is fed by the outline, not by how hard she moves); ash and erosion that stay |
| Persistence / temporal composition | `echo` (trails), smoke and wake fields | A history she can touch: stored silhouettes that later movement disturbs; regions of the picture running at different delays |
| Spatial detachment | Smoke leaves the body with the room's air | Imagery that starts locked to the body and is released by a control, then lives by its own rules |
| Gravity | Buoyancy and weight in the fire's air | The body as attractor or repeller; gravity as an operator's control, including reversed |
| Viscosity, Tension, Growth | Nothing direct (`petri`, `coral` are pictures, not growth that persists) | All of it |
| Resonance | Nothing: no audio in the file | Audio in, and a response in the contour |
| Extended body | The opposite: silks are a tracking problem (NEXT.md, item 1) | A mode where what moves is body, silk included |
| Material transformation, the expressive chain | Three separate persistent fields | ONE substance field that every material reads and writes, with state controls the operator plays live |

## What follows from it

The central piece is the last row: one persistent substance, deposited by movement, that
does not reset when the look changes, with a few live controls of its state (viscosity,
gravity and its sign, combustion, freeze). Combustion, viscosity, gravity and persistence
are then states of that one field, not four shaders, and a change of look is a change of
its physics and its rendering, not a cut to another simulation.

The pieces for it exist: the fire's fluid (velocity with advection, confinement, pressure
relaxation), the Distance node (distance and direction from the body, for depositing,
attracting and adhering), the tracker's motion. Tension and growth need different
machinery (points and springs; a reaction that spreads) and come after.
