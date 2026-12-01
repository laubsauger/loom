# Two players facing one projection

Both players face the display and the tracking cameras. Give each a marked home position with enough clearance for their full reach, accounting for the person, the camera's coverage, and any spectators. Keep the play volume in front of each player. Cross-lane actions happen in the virtual scene. The game should work from a comfortable stance and with small-to-medium arm movements. Use empty hands for the first tests.

## First prototype · Contest the center with virtual blades

Use one shared arena and two full-body avatars. Each avatar occupies its player's side of the screen and mirrors their upper-body movement. Keep the view nearly frontal with enough perspective and shadow to show where the hands sit in depth. The avatars' light blades project into a shared central play volume even though the physical player zones stay separate. Use visible hand-to-tip motion and distinct colors. Set the contested space through virtual target placement and reach calibration.

**What happens in a round**

1. Each player raises a hand and sees their colored blade. Move the hand within an easy reach box to calibrate a comfortable range. Start with a stationary practice target to confirm left/right mapping, scale and feedback.
2. A bright ring appears in the center in the serving player's color. One blade pass through it launches an orb toward the other player's goal. The orb travels slowly enough for the other player to read and return it by putting their blade in its path.
3. Returns bend the orb's route based on the on-screen contact and hand motion, within a bounded range. A miss scores a point. Reset immediately to the center and alternate who serves. During the first test use one orb, first to three points and a visible serve cue.
4. Once returns feel fair, try blade-on-blade contact as a second mode. Put a luminous crest in each avatar's reachable virtual space and let a player intercept an incoming blade before it tags their crest. Use a clear flash and brief separation after contact. Compare whether players genuinely respond to one another or just swing constantly. Keep the orb version if it produces better exchanges.

The first version plays like a rally with a sword-shaped controller. It gives players a clear place to look and a reason to take turns moving. The crest variant tests the direct duel once you know that projected depth, reactions and blade visibility hold up.

### Minimum implementation

- Lock players to stable IDs after ready. Match floor marks, avatar placement, blade color and goal color. During entry, show the avatar and its blade before starting a round. Pause scoring on track loss. Show that play is waiting and require readiness on return. A new track starts a new round.
- Use pelvis/shoulder-relative wrist position as the first control input. Test a predictable blade orientation from the forearm with constrained tilt. If reliable hand orientation is already available, compare it in the room. Make the visible blade match the game collider. Avoid requiring users to point an unseen palm at a tiny depth target.
- Keep stage coordinates for tracking and a separate arena transform. Normalize comfortable travel per player, apply presentation mirroring once and map bounded reach into the shared virtual volume. Give targets a readable depth cue such as an offset shadow, approach glow or a trail. Verify by asking the person on each floor mark to move their hand screen-left and forward toward the projection.
- Sample the continuous swept path of the virtual blade between valid poses against the ring, the orb and any opposing blade used by the variant. Bound the virtual motion and require a new contact after separation. A stale input or reset cannot generate a sweep. After an orb miss, begin the next serve from a known position. Tie particle and audio feedback to the actual hit.
- Reuse the two-person HMR input path for body placement. Start with wrists, shoulders and pelvis, plus simple avatars. Try the fitted HMR mesh for readable body language or body-attached material after the game loop works. Score from the calibrated joint-driven blade.

## Formats worth testing next

| Format | How a turn plays | Why it belongs in this room | What it needs |
|---|---|---|---|
| **Split-screen first-person co-op** | Two players see adjacent views of the same room. One holds a virtual shield over an opening while the other redirects floating objects through it. Swap roles at the next obstacle. | Both face forward and get an immediately readable target in their own viewport. The second view should reveal information or reach the other side of a puzzle. | Use fixed or slowly following cameras. Pose controls hands and tools. Render the same game state and tracking samples from both viewpoints. Keep a shared goal marker across views and measure the extra rendering cost at final projection size. |
| **Shared physics sandbox** | One player lifts an end of a luminous beam while the other catches the far end. They can tip it to roll a ball or stack a second object on it. Start without a score. | Cooperation emerges from where two virtual hands meet. Spectators can follow a shared object without learning whose split is whose. | Start with one beam, one ball and generous hand handles. Use compliant grabs and cap impulses under jitter. A shared front/three-quarter view should preserve left/right ownership. |
| **Shadow sculpture puzzle** | One person freezes a body cast, then the second adds a pose. Move a virtual light to combine their shadows into a target. Let either player replace a cast. | Their 3D bodies become the pieces. Viewers can see the live stance, the frozen forms and the shadow from the same side of the room. | A stable posed surface pays off in the silhouette, occluded sides and limb gaps. Use a fixed perspective and a visible target on a virtual receiver. |
| **Fur transfer duet** | Each dancer leaves a short colored trail in a shared volume. Crossing someone else's trail grows a stripe of longer material on the touched body patch. They swing or shake the new stripe to show it off. | Both dancers alternate between offering a pose and changing the other avatar. The coat is the reward. A short trail keeps authorship legible from across the room. | Use the fitted surface to retain strokes through a turn, plus per-body groom simulation and the production light rig. Begin with a single stripe per player and profile both grooms at once. |
| **One shared view, two scales** | One player appears as a small character moving in a tabletop world. The other tilts its floor or moves an obstacle with broad hand gestures. Swap roles after a short run. | The players get genuinely different jobs through one projection. A close-up inset is useful only if the small character loses visibility. | Pelvis and hand input with role-specific bounds. Start with one ramp and one goal. Show the big player's hand proxy ahead of the move so the other person can react. |

## Pick a viewpoint by what players need to see

| View | Use it when | Room test |
|---|---|---|
| **Shared frontal / shallow three-quarter** | Both players act on one visible object or arena. This is the first choice for the blade game, sandbox and duet. | A person watching from the left or right floor mark can point to their own avatar, the shared target and the next possible contact. |
| **Two fixed first-person views** | Each player needs a different line of sight or task. Use a fixed virtual eye with some depth cues so body motion does not shake the whole screen. | Each player can watch their own viewport without losing cause and effect when the other person acts. Text and silhouettes still read at half-width. |
| **Side view or spectator inset** | A puzzle explicitly requires judging gaps, clearance or shadows from the side. Reserve the side image for inspection or replay unless the controls are explicitly mapped to that plane. | The player can advance, retreat and recover while still looking forward. If a direction repeatedly feels reversed or invisible, change the view or control plane. |

## Room decision and performance

Run the shared blade/rally prototype first with an operator and two pairs unfamiliar with the controls. Put them on the marks and show the scene. Watch whether they find their avatars, get a first return, can explain what just scored, and voluntarily replay. Have them try small comfortable movements, then inspect where they reach, look and step under pressure. Favor virtual reach and target visibility over encouraging larger physical swings. Try the crest or first-person variant only to answer a specific issue or test the alternative mechanic.

Test with the intended show camera feeds and all live processes active. Profile tracking cadence and pose age per person, input-to-contact latency, missed or ghost contacts, and frame intervals. Verify one player can briefly drop out without moving the other player's avatar or swapping colors. Apply the 10-minute full-pipeline 30 FPS gate from [LOOM-POM-POM.md](LOOM-POM-POM.md) at the intended resolution and full visual quality for whichever multiplayer scene ships. A split-screen build must pass with both active views. Test any two-groom build with both coats lit at full density.
