import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createTakePlayer, readTake, type TakeTiming } from "../devices/body-take.ts";

/**
 * T1922b — `pnpm body:frames`: a take's camera pictures as an image sequence, one per output
 * frame, each the picture of the sample Body Mesh In's take playback shows at that frame (the
 * same playout, the same delay: the nearer of the two samples it mixes). Frame N of this
 * sequence and frame N of a Loom render of the take at the same rate are the same instant,
 * which is what a side-by-side of the camera and the body needs.
 */
const USAGE = `pnpm body:frames <take.loomtake> <outdir> [options]

  --fps N              output frames per second (default 30)
  --from S             the first frame's time in the take, seconds (default 0)
  --seconds S          how long (default: to the take's end)
  --delay MS           Body Mesh In's Delay in milliseconds (default 0: automatic, as the node)
  --keypoints          draw each person's 2D joints and box over the picture (needs ffmpeg)

Writes <outdir>/00000.jpg, 00001.jpg, ... Before the first sample is shown, the first picture.
The take must have been recorded with pictures (pnpm body:record does by default).`;

function fail(message: string): never {
  process.stderr.write(`${message}\n\n${USAGE}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.length < 2) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(args.includes("--help") ? 0 : 2);
}
const [takeFile, outDir] = [resolve(args[0]!), resolve(args[1]!)];
const flag = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? undefined : args[at + 1];
};
const number = (name: string, fallback: number): number => {
  const text = flag(name);
  if (text === undefined) return fallback;
  const value = Number(text);
  if (!Number.isFinite(value)) fail(`--${name} needs a number, not ${text}.`);
  return value;
};
const take = readTake(new Uint8Array(readFileSync(takeFile)));
if (!take.header.pictures) fail(`${takeFile} was recorded without pictures.`);
const fps = number("fps", 30);
const from = number("from", 0);
const seconds = number("seconds", take.header.durationMs / 1000 - from);
const delay = number("delay", 0);
const keypoints = args.includes("--keypoints");
if (keypoints) {
  const probe = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  if (probe.error !== undefined || probe.status !== 0) fail("--keypoints draws with ffmpeg, which is not on PATH (brew install ffmpeg).");
}

const player = createTakePlayer(take, { playout: { interpolate: true, delayMs: delay } });
const timing: TakeTiming = { speed: 1, offsetSeconds: 0, loop: false };
const firstPicture = take.events.findIndex((_, index) => take.picture(index) !== undefined);
const count = Math.max(0, Math.floor(seconds * fps));
mkdirSync(outDir, { recursive: true });

/** The picture's size in pixels, read off the JPEG's start-of-frame marker. */
function jpegSize(bytes: Uint8Array): [number, number] {
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) break;
    const marker = bytes[at + 1]!;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (marker >= 0xc0 && marker <= 0xc3) return [(bytes[at + 7]! << 8) | bytes[at + 8]!, (bytes[at + 5]! << 8) | bytes[at + 6]!];
    at += 2 + length;
  }
  throw new Error("a picture that is not a baseline or progressive JPEG");
}

let held = 0;
for (let frame = 0; frame < count; frame += 1) {
  const chosen = player.pictureAt(from + frame / fps, timing);
  if (chosen === undefined) held += 1;
  const index = chosen ?? firstPicture;
  const picture = take.picture(index);
  if (picture === undefined) fail(`event ${index} of ${takeFile} has no picture.`);
  const path = join(outDir, `${String(frame).padStart(5, "0")}.jpg`);
  if (!keypoints) {
    writeFileSync(path, picture);
    continue;
  }
  const [width, height] = jpegSize(picture);
  const boxes: string[] = [];
  for (const person of take.persons(index)) {
    const [x0, y0, x1, y1] = person.bbox;
    boxes.push(`drawbox=x=${Math.round(x0 * width)}:y=${Math.round(y0 * height)}:w=${Math.max(1, Math.round((x1 - x0) * width))}:h=${Math.max(1, Math.round((y1 - y0) * height))}:color=lime@0.9:t=2`);
    for (let joint = 0; joint < person.joints2d.length / 2; joint += 1) {
      const x = Math.round(person.joints2d[joint * 2]! * width);
      const y = Math.round(person.joints2d[joint * 2 + 1]! * height);
      boxes.push(`drawbox=x=${x - 2}:y=${y - 2}:w=5:h=5:color=yellow@0.95:t=fill`);
    }
  }
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "jpeg_pipe", "-i", "-", "-vf", boxes.length === 0 ? "null" : boxes.join(","), "-q:v", "3", path], { input: picture });
}
process.stdout.write(`wrote ${count} frames at ${fps} fps to ${outDir}${held > 0 ? ` (${held} before the first sample show the first picture)` : ""}\n`);
