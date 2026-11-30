# Hyperreal Eye: room mode

One eye per studio surface, each following the people the studio's depth cameras see.
Built 2026-11-30. Task row: SPEC.md T1886b.

## What it is

- `hyperreal-eye.loom.json` renders six eyes on one 1920 x 1080 sheet when `slider_sheet` is 1.
  Each tile has its own gaze, its own blink timing and its own lashes.
- A cut node and a WHIP out per tile publish the tiles as separate streams, so the studio needs
  no code change: it plays the same stream paths it plays for any feed.
- `room/people_osc.py` reads people positions from the studio-manager hub and sends one gaze
  per surface to Loom over OSC. Positions only: no image, no identity.

| Surface | Tile on the sheet (x, y, w, h) | Stream path | Output size |
|---|---|---|---|
| Big wall | 0, 0, 1280, 720 | `silk` (through `switch_feed`) | 1920 x 1080 |
| Mirror | 1280, 0, 640, 640 | `silk-mirror` | 1080 x 1080 |
| Gold frame (upright) | 1280, 640, 248, 440 | `silk-gold` | 606 x 1080 |
| Gallery frames (upright, one shared eye) | 1560, 640, 248, 440 | `silk-frames` | 606 x 1080 |
| Book | 0, 720, 480, 360 | `silk-book` | 960 x 720 |
| Couch wall | 480, 720, 480, 360 | `silk-couch` | 960 x 720 |

## Start it

1. Site node on this Mac: `cd ~/work/code/studio-world && mediamtx mediamtx.yml`
2. Open `hyperreal-eye.loom.json` in Loom. Recall `Room` on the bank `presets_room`
   (sheet on, five extra WHIP outs on). `Single` puts the one full picture back.
3. Gaze bridge: `python3 -I projects/hyperreal-eye/room/people_osc.py --print`
   - `--fake` walks an invented person around the room, for tests without cameras.
   - `--flip mirror,gold` swaps left and right on the named surfaces.
   - `--smooth 0.35` seconds of easing, `--hold 1.5` seconds a gaze stays after its person drops out.
4. Studio onto the streams: `cd ~/work/code/sentient-studio && CUTS_ON=mac scripts/studio/feed-up.sh silk`
5. Gallery frames onto their own eye (the script points them at `silk`):

   ```sh
   MAC=$(ipconfig getifaddr en0); H=http://192.168.1.66:4310; J='Content-Type: application/json'
   curl -X PUT -H "$J" -d "{\"source\":\"whep://$MAC:8889/silk-frames/whep\",\"sourceOnDemand\":false}" \
     $H/api/fleet/windows-monster/mediamtx/paths/silk-frames
   curl -X PUT -H "$J" -d '{"frames":{"office":{"kind":"stream","path":"silk-frames"}}}' \
     $H/api/fleet/windows-monster/frames/content     # one entry per frame
   ```

Stop: `scripts/studio/feed-down.sh`, recall `Single`, stop the bridge.

## Nodes in the network

- `oscin_roomgaze` (UDP 9100) -> `lag_roomgaze` -> `wgsl_hero` and `wgsl_lashcurves`
  parameters `<surface>X`, `<surface>Y`, `<surface>On`.
- `slider_roomtrack`: how firmly the eyes lock on a person (0 = idle gaze only).
- `slider_sheet`: sheet on or off. `presets_room` sets it together with the WHIP outs.
- `wgsl_cut_<surface>` -> `whipout_<surface>`; `switch_feed` sends the wall tile to `whipout1` when the sheet is on.
- Without the sheet, the single eye follows the mirror's gaze (`oscin_roomgaze` channels `x`, `y`, `present`).

## Things to know

- A lid shape change in `wgsl_hero` must be repeated in `wgsl_lashcurves`: it carries its own copy
  of the lid margins and of the sheet's tile order.
- The sheet uses the active scene. Use the Hero scene; in Binocular every tile shows a pair.
- Upright tiles are 248 x 440 and are scaled up, so gold frame and gallery frames are soft.
- One gallery frame hangs landscape and gets the upright stream too.
- Hub endpoints: `GET /api/floorplan/people`, `GET /api/floorplan` on `http://192.168.1.66:4310`.
- WHIP out bitrate that kept every screen smooth: 8000 kbps on `whipout1` (16000 flooded the frames' Wi-Fi).

## Not done

- Frame time with six encodes is not measured.
- Left and right per surface were checked by the owner on site only in general ("tracking works").
- Lips on the wall and colony are switched off until the lips look right (presets `Wall`, `Colony`).
