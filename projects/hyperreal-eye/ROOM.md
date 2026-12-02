# Hyperreal Eye: room mode

One eye per studio surface, each following the people the studio's depth cameras see.
Built 2026-11-30. Task row: SPEC.md T1886b.

## What it is

- `hyperreal-eye.loom.json` renders six eyes on one 1920 x 1080 sheet when `slider_sheet` is 1.
  Each tile has its own gaze, its own blink timing and its own lashes. At 0 it renders the
  single picture, and the same streams carry centre crops of it.
- A cut node and a WHIP out per surface publish the tiles as separate streams, so the studio
  needs no code change: it plays the same stream paths it plays for any feed.
- `room/people_osc.py` reads people positions from the studio-manager hub and sends one gaze
  per surface to Loom over OSC. Positions only: no image, no identity.

| Surface | Tile on the sheet (x, y, w, h) | Cut node | Stream path | Output size |
|---|---|---|---|---|
| Big wall | 0, 0, 1280, 720 | `wgsl_cut_wall` | `silk` (`whipout1`) | 1920 x 1080 |
| Gold frame (upright) | 1280, 640, 248, 440 | `wgsl_cut_portrait` | `silk-portrait` | 606 x 1080 |
| Gallery frames (upright, one shared eye) | 1560, 640, 248, 440 | `wgsl_cut_frames` | `silk-frames` | 606 x 1080 |
| Book | 0, 720, 480, 360 | `wgsl_cut_book` | `silk-book` | 960 x 720 |
| Mirror | 1280, 0, 640, 640 | none | none | |
| Couch wall | 480, 720, 480, 360 | none | none | |

The mirror and couch tiles render but are not published (state of 2026-11-30: the mirror
belonged to another piece that evening). To publish one, copy a cut node and a WHIP out.

## Start it

1. Site node on this Mac: `cd ~/work/code/studio-world && mediamtx mediamtx.yml`
2. Open `hyperreal-eye.loom.json` in Loom. Set `slider_sheet` to 1. The four WHIP outs publish
   as soon as the file is open.
3. Gaze bridge: `python3 -I projects/hyperreal-eye/room/people_osc.py --print`
   - `--fake` walks an invented person around the room, for tests without cameras.
   - `--flip mirror,gold` swaps left and right on the named surfaces.
   - `--smooth 0.35` seconds of easing, `--hold 1.5` seconds a gaze stays after its person drops out.
4. Studio onto the streams. `feed-up.sh` expects other stream names, so these are the calls
   (hub `H`, this Mac's address `MAC`):

   ```sh
   MAC=$(ipconfig getifaddr en0); H=http://192.168.1.66:4310; J='Content-Type: application/json'
   cd ~/work/code/sentient-studio/scripts/studio
   curl -s $H/api/fleet/windows-monster/projectors/show > before-projectors.json   # for feed-down.sh
   curl -s $H/api/fleet/windows-monster/frames/content > before-frames.json
   for p in silk silk-portrait silk-book silk-frames; do
     curl -X PUT -H "$J" -d "{\"source\":\"whep://$MAC:8889/$p/whep\",\"sourceOnDemand\":false}" \
       $H/api/fleet/windows-monster/mediamtx/paths/$p; done
   print -l silk silk-portrait silk-book silk-frames > feed-paths.txt
   curl -X POST -H "$J" $H/api/fleet/windows-monster/projectors/apply -d '{"players":{
     "wall":{"override":{"kind":"stream","id":"silk"}},
     "frame":{"override":{"kind":"stream","id":"silk-portrait"}},
     "book":{"override":{"kind":"stream","id":"silk-book"}}}}'
   curl -X PUT -H "$J" -d '{"frames":{"office":{"kind":"stream","path":"silk-frames"}}}' \
     $H/api/fleet/windows-monster/frames/content     # one entry per frame
   ```

   - No reader on a stream: its player is stopped. Launch it:
     `curl -X POST -H "$J" -d '{"name":"wall"}' $H/api/fleet/msi/players/launch`
     (`wall` and `frame` on `msi`, `book` on `morpheus`).
   - `frame-manager not reachable`: start the frame server:
     `curl -X POST -H "$J" -d '{"only":["frame-server"]}' $H/api/fleet/windows-monster/session/up`

Stop: `scripts/studio/feed-down.sh`, stop the bridge and the site node. If a surface then keeps
an eye stream, delete the leftover relay on the studio node
(`curl -X DELETE $H/api/fleet/windows-monster/mediamtx/paths/silk-frames`, and so on).

## Nodes in the network

- `oscin_roomgaze` (UDP 9100) -> `lag_roomgaze` -> `wgsl_hero` and `wgsl_lashcurves`
  parameters `<surface>X`, `<surface>Y`, `<surface>On`.
- `slider_roomtrack`: how firmly the eyes lock on a person (0 = idle gaze only).
- `slider_sheet`: sheet on or off. Every cut reads it and moves from its centre crop to its tile.
- `wgsl_cut_<surface>` -> WHIP out, as in the table.

## Watch mode (SPEC.md T1944b)

`slider_watch` at 1: an eye is shut until a person stands inside its own view cone, then it rips
open and stays frightened of that person. When the person leaves, it shuts. At 0 the room mode
above is unchanged (rendered picture identical).

What the eye does, and where each number comes from:

| When (after the person is seen) | What | Source |
|---|---|---|
| 0 to 0.1 s | Lids fly open past their rest opening. | Art direction: the jump scare. |
| 0 | Pupil is wide: the eye was shut, so it is dark adapted. | Physiology. |
| 0.17 s | Gaze snaps to the person. Before that the eye looks where it rested. | Saccade latency to a sudden target is about 0.2 s. |
| 0.2 to 1 s | Pupil closes down. | Light reflex: starts 180 to 230 ms late, smallest after 1 to 1.5 s. |
| 0 to about 0.6 s | Frozen stare on the person, no blink. | Threat first holds the gaze on its source (longer fixations on a threat cue). |
| 0.6 to 1.4 s | Searching starts and stays for as long as the person is there. | Later, anxious viewing: more and shorter fixations. |
| 1 to 2.8 s | Pupil opens again and stays a little wide. | Arousal dilation is slow, several hundred ms and more. |
| while seen | Lids stay wider than rest. | Fear expression widens the eyes (Susskind 2008). |

The searching gaze: fixations of 0.2 to 0.5 s. Half stay on the face (1 to 2 degrees apart), three
in ten search close around it (2 to 4 degrees), two in ten are a glance away to the side (8 to 15
degrees) that comes straight back. Every jump lasts 23 ms plus 2.7 ms per degree (Collewijn 1988),
so a glance away takes about 55 ms.

- The bridge sends a second gaze per surface for the nearest person inside the cone:
  `/eye/<surface>/sx`, `/sy`, `/seen`. `--cone 38` is the half angle in degrees, `--reach 5` the
  distance in metres. Once seen, a person stays seen until 6 degrees and half a metre further out,
  so standing at the edge of the cone does not make the eye flap.
- `lag_roomseen` eases `seen` fast, `lag_roomcalm` slowly. The gap between the two is the startle.
  The shaders read the time since the person appeared back from `lag_roomcalm` (Lag eases
  exponentially with its lag as time constant, checked in the node's code) and use its lag of 1.4 s: change the lag and the `1.4` in `setWatch` together (both `wgsl_hero` and `wgsl_lashcurves`).
- The gaze numbers are in `dartTarget` and `nervousDart`, the pupil in `watchPupil` (hero only).
- Works with the sheet on or off. With the sheet off the single eye uses the wall's channels.
- Never run live yet. Test clip of 2026-12-02 was driven by expressions, not by tracking.
- Sound for the reactions is a to-do: SPEC.md T1945b.

## Base behaviour and arousal (all modes)

Since 2026-12-02 the eye's own movement uses human numbers in every mode, and emotion sits on top:

- A gaze jump lasts 23 ms plus 2.7 ms per degree (before: 112 ms plus 7.5 ms per degree, a glide).
  It lands 2 to 8 percent short and a small second jump corrects it about 0.13 s later.
- A microsaccade is a third of a degree in 25 ms, about once a second.
- `slider_arousal`, calm (0) to frightened (1), on top of whatever the eye is doing: wider lids, a
  wider pupil (never more than half the iris), the searching gaze of watch mode, fixations up to
  twice as fast (`expression_gazetempo` feeds `speed_fixation`), and up to six in ten blinks skipped.
  These are the changes measured at film jump scares: shorter fixations, more of them, larger
  jumps, a larger pupil, suppressed blinking (Seppala et al. 2025).
- Music adds to arousal: `expression_eyeresponse` publishes `arousalAdd` from harmonic tension and hits.
- Watch mode sets its own arousal for lids, pupil, gaze and blinks; its fixation tempo is its own.

## Things to know

- A lid shape change in `wgsl_hero` must be repeated in `wgsl_lashcurves`: it carries its own copy
  of the lid margins (`shapedMargins`, the function the lashes read) and of the sheet's tile order.
- The sheet uses the active scene. Use the Hero scene; in Binocular every tile shows a pair.
- Upright tiles are 248 x 440 and are scaled up, so gold frame and gallery frames are soft.
- One gallery frame hangs landscape and gets the upright stream too.
- Hub endpoints: `GET /api/floorplan/people`, `GET /api/floorplan` on `http://192.168.1.66:4310`.
- WHIP out bitrate that kept every screen smooth: 8000 kbps on `whipout1` (16000 flooded the frames' Wi-Fi).

## Not done

- Frame time with six encodes is not measured.
- Left and right per surface were checked by the owner on site only in general ("tracking works").
- Lips on the wall and colony are switched off until the lips look right (presets `Wall`, `Colony`).
