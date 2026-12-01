import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createTakeRecorder, TakeFormatError, type TakeEncoding } from "../devices/body-take.ts";
import { HMR_STUDIO_BRIDGE_URL } from "../devices/hmr-studio-protocol.ts";
import { createHmrStudioClient } from "../devices/hmr-studio.ts";

/**
 * T1922b — `pnpm body:record`: record HMR Studio's stream into a take (`.loomtake`, the format
 * in `devices/body-take.ts`) without the app, through the client Body Mesh In uses live (Node
 * has a WebSocket). Every frame is kept with the time it arrived here; Body Mesh In's Source:
 * Take plays it back at the frame clock through the same playout.
 */
const USAGE = `pnpm body:record <out.loomtake> --seconds S [options]

  --seconds S          how long to record (required)
  --url URL            HMR Studio's bridge; default ${HMR_STUDIO_BRIDGE_URL}
  --encoding E         int16 (default: posed vertices relative to the hips in steps of 2^-14 m,
                       half the size) or f32 (the stream bit for bit)
  --no-pictures        do not ask for the camera picture (HMR Studio then encodes no JPEG)

Put a take where the app finds it (public/media/...) and set Body Mesh In's Source to Take.`;

function fail(message: string): never {
  process.stderr.write(`${message}\n\n${USAGE}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.length === 0) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}
const out = args[0]!.startsWith("--") ? fail("The first argument is the file to write.") : resolve(args[0]!);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? undefined : args[at + 1];
};
const seconds = Number(flag("seconds"));
if (!(seconds > 0)) fail("--seconds S is required, a number above 0.");
const url = flag("url") ?? HMR_STUDIO_BRIDGE_URL;
const encoding = (flag("encoding") ?? "int16") as TakeEncoding;
if (encoding !== "int16" && encoding !== "f32") fail(`--encoding is int16 or f32, not ${encoding}.`);
const pictures = !args.includes("--no-pictures");

const startedAt = performance.now();
const recorder = createTakeRecorder({ startedAt, source: url, encoding });
let stopped: string | undefined;
const arrivals: number[] = [];
let empties = 0;
const client = createHmrStudioClient({ url, now: () => performance.now(), preview: pictures });
client.listen((event) => {
  if (stopped !== undefined) return;
  try {
    recorder.add(event);
  } catch (error) {
    if (!(error instanceof TakeFormatError)) throw error;
    stopped = error.message;
    return;
  }
  if (event.kind === "frame") arrivals.push(event.at);
  if (event.kind === "empty") empties += 1;
});
process.stdout.write(`recording ${seconds} s from ${url} (${encoding}${pictures ? ", camera pictures" : ""})\n`);
await new Promise((done) => setTimeout(done, seconds * 1000));
client.close();
if (recorder.frames() === 0) {
  process.stderr.write(`No mesh frame came from ${url} in ${seconds} s${client.error() === undefined ? "" : `: ${client.error()}`}${stopped === undefined ? "" : ` (${stopped})`}. Is HMR Studio running with someone in view?\n`);
  process.exit(1);
}
const bytes = recorder.finish();
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, bytes);
const intervals = arrivals.slice(1).map((at, index) => at - arrivals[index]!).sort((a, b) => a - b);
const q = (p: number): string => (intervals[Math.min(intervals.length - 1, Math.floor(p * intervals.length))] ?? 0).toFixed(1);
const span = ((arrivals.at(-1) ?? 0) - (arrivals[0] ?? 0)) / 1000;
process.stdout.write(
  [
    `wrote ${out}`,
    `  ${recorder.frames()} frames in ${span.toFixed(2)} s (${((recorder.frames() - 1) / Math.max(span, 1e-9)).toFixed(2)} a second), ${empties} empty answers`,
    `  arrival intervals ms: p05 ${q(0.05)}, median ${q(0.5)}, p95 ${q(0.95)}, max ${q(1)}`,
    `  ${(bytes.byteLength / 1e6).toFixed(1)} MB, ${(bytes.byteLength / 1e6 / seconds).toFixed(2)} MB a second`,
    ...(stopped === undefined ? [] : [`  stopped early: ${stopped}`]),
  ].join("\n") + "\n",
);
process.exit(0);
