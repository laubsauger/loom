import { createPacedGate } from "@runtime/backend/frame-pacing.ts";

/**
 * §T1809b — one WHIP session: a `MediaStream` published to a WHIP endpoint over WebRTC
 * (design `docs/whip-out-design-2026-11-17.md`). No React, no document, no canvas: the
 * pump (`use-whip-outputs.ts`) owns the stream's tracks and hands them here.
 *
 * What a receiver is promised (the studio's MediaMTX, and MediaMTX in general): H.264
 * only, in the one profile asked for, packetization mode 1, no B-frames (measured for all
 * four profiles: I and P pictures only); a key frame on a clock; Opus only for sound; the
 * size held and the frame rate given way under load. The offer goes in ONE
 * non-trickle POST; the session the server names in `Location` is DELETEd on teardown.
 * A failed POST or a dropped connection is retried every `WHIP_RETRY_MS` until `stop()`.
 *
 * A bearer token is session state: it is sent as a header and appears in no URL, status
 * or error text here.
 */

export const WHIP_RETRY_MS = 2000;
/** How long ICE gathering may take before the offer is posted with what it has. */
const ICE_GATHER_MS = 1500;

export type WhipEndpoint = { readonly url: string } | { readonly refusal: string };

/**
 * `<server>/<path>/whip`, or why not. The Server URL is a saved parameter, so a login or
 * a query string in it (a password, `?jwt=`, `?token=`) is refused by name.
 */
export function whipEndpoint(server: string, path: string): WhipEndpoint {
  const trimmed = server.trim();
  if (trimmed === "") return { refusal: "Set Server to a WHIP server, for example http://127.0.0.1:8889." };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { refusal: `Server is not a URL: write it as http://host:port.` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { refusal: "Server must start with http:// or https://." };
  if (url.username !== "" || url.password !== "") {
    return { refusal: "Remove the login from Server: the URL is saved with the project. Enter a token in the Stream section instead." };
  }
  if (url.search !== "" || url.hash !== "") {
    return { refusal: "Remove the query string from Server: the URL is saved with the project. Enter a token in the Stream section instead." };
  }
  const name = path.trim().replace(/^\/+|\/+$/g, "");
  if (name === "") return { refusal: "Set Stream path to the stream's name on the server." };
  if (!/^[A-Za-z0-9._~/-]+$/.test(name)) return { refusal: "Stream path may hold letters, digits, and . _ ~ - / only." };
  return { url: `${url.origin}${url.pathname.replace(/\/+$/, "")}/${name}/whip` };
}

/** True when a token sent to this endpoint travels unencrypted beyond this machine. */
export function sendsTokenInClear(endpoint: string): boolean {
  const url = new URL(endpoint);
  return url.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export type WhipState = "connecting" | "live" | "retrying" | "stopped";

export interface WhipMeasured {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly kbps: number;
  /** The `profile-level-id` actually negotiated, or "" when the report names none. */
  readonly profile: string;
}

/**
 * T2032b — what the sender did over the last sampling interval (about a second), from the
 * peer's own statistics (`getStats`): where a WHIP Out loses frames. Rates are differences of
 * the browser's counters over the interval; null is a figure this browser's report does not
 * carry, never zero.
 */
export interface WhipTiming {
  /**
   * T2061b: frames the render loop drew into the stream's canvas, a second: the loop's own
   * rate, less the frames it did not draw. Null when the pump does not say (a backend
   * whose presentations report nothing).
   */
  readonly drawnFps: number | null;
  /**
   * Frames the pump asked the canvas track for, a second: one per frame drawn, thinned to the
   * Frame rate where the loop runs faster ({@link createCapturePacer}). Null when the pump does not say.
   */
  readonly requestedFps: number | null;
  /** Frames the track handed the encoder, a second (`media-source.frames`). */
  readonly sourceFps: number | null;
  /** Frames the encoder finished, and frames sent, a second. */
  readonly encodedFps: number;
  readonly sentFps: number;
  /** Frames handed to the encoder that it did not encode, a second: what it dropped to keep up. */
  readonly droppedFps: number | null;
  /** Encoder time per encoded frame, ms. */
  readonly encodeMs: number | null;
  /** Why the encoder is holding quality back: `none`, `cpu`, `bandwidth` or `other`; "" when the report does not say. */
  readonly limitation: string;
  /** Round trip to the server, ms: the receiver's report when there is one, else the connection's own. */
  readonly rttMs: number | null;
  /** Key frames encoded in the interval. */
  readonly keyFrames: number;
}

export interface WhipPublisherOptions {
  readonly url: string;
  /** The caller owns the tracks. */
  readonly stream: MediaStream;
  /** The video sender's maximum, kbit/s. */
  readonly kbps: number;
  /** The H.264 profile to send: the first four hex digits of its `profile-level-id`. */
  readonly profile: string;
  /** Ask the encoder for a key frame this often while live; 0 leaves it to the server. */
  readonly keyFrameSeconds: number;
  /** Sent as `Authorization: Bearer`; never stored or echoed. */
  readonly token?: string | undefined;
  readonly onChange: () => void;
}

/** The browser pieces, injectable so a test can stand a fake peer and server in. */
export interface WhipPublisherDeps {
  readonly createPeer: () => RTCPeerConnection;
  readonly capabilities: (kind: "video" | "audio") => readonly RTCRtpCodec[];
  readonly fetch: typeof fetch;
  readonly setTimeout: (run: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly now: () => number;
}

export interface WhipPublisher {
  readonly state: WhipState;
  /** Why it is retrying; empty while connecting or live. */
  readonly error: string;
  /** What the encoder sent over the last sampling interval, or null before two samples. */
  readonly measured: WhipMeasured | null;
  /** T2032b: the sender's frame counts and limits over the last sampling interval, or null before two samples. */
  readonly timing: WhipTiming | null;
  /**
   * Reads the sender's statistics; call about once a second. T2032b: `requested` is the count,
   * so far, of frames the caller asked its canvas track for; T2061b: `drawn` the count of
   * frames drawn into its canvas.
   */
  sample(requested?: number, drawn?: number): Promise<void>;
  /** Ends the session for good (DELETE, keepalive so it survives a page going away). */
  stop(): void;
}

/**
 * T2061b — WHICH FRAMES OF THE LOOP THE STREAM TAKES. A canvas track opened at rate 0 hands
 * the encoder one frame per `requestFrame()`, taken when the canvas is next drawn; a second
 * request before that draw is the same request. So a request belongs to a FRAME THE LOOP
 * DREW, not to a tick of the display: asked for on a clock of its own (as this pump first
 * did, a Frame rate accumulator on the display's ticks), requests and draws are two cadences
 * of one rate with nothing between them, and wherever the loop's frames shift by a refresh
 * against the requests, two requests meet one draw (the encoder gets one frame for two) and
 * the next draw meets none (a rendered frame no viewer sees). Measured on a show machine:
 * 19 to 25 frames a second handed over of 30 asked, for a second in every 16.7.
 *
 * `due` is asked on every tick of the loop's frames with what the stream's presentation
 * reports: how many frames the loop has drawn into its canvas, and when the last was. A new
 * frame is one request while the Frame rate is the loop's or above it, so every frame drawn
 * is a frame sent. A lower Frame rate thins the loop's frames through the loop's own gate
 * (`frame-pacing.ts`): the frame nearest each due time, the rate exact, and no frame's
 * length other than the two whole numbers of loop frames around the ratio. From a backend
 * whose presentations report nothing, every tick is taken for a frame.
 */
export interface CapturePacer {
  due(drawn: { readonly frames: number; readonly at: number | null } | undefined, tickMs: number, loopFps: number): boolean;
}

export function createCapturePacer(frameRate: number): CapturePacer {
  const gate = createPacedGate();
  let seen: number | undefined;
  return {
    due(drawn, tickMs, loopFps) {
      if (drawn === undefined) return gate.due(tickMs, 1000 / frameRate);
      if (drawn.frames === seen) return false;
      seen = drawn.frames;
      if (frameRate >= loopFps) return true;
      // Nothing drawn yet is no frame to place on the thinning's clock.
      return drawn.at !== null && gate.due(drawn.at, 1000 / frameRate);
    },
  };
}

export function browserWhipDeps(): WhipPublisherDeps {
  return {
    createPeer: () => new RTCPeerConnection(),
    capabilities: (kind) => RTCRtpSender.getCapabilities(kind)?.codecs ?? [],
    fetch: (input, init) => fetch(input, init),
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => performance.now(),
  };
}

/** The `profile-level-id` of a codec line, lower case, or "" when it names none. */
const profileLevelId = (fmtp: string | undefined): string => /profile-level-id=([0-9a-f]{6})/i.exec(fmtp ?? "")?.[1]?.toLowerCase() ?? "";

/**
 * H.264 with packetization mode 1 in the asked profile ONLY (`profile` is the first four
 * hex digits of its `profile-level-id`, e.g. "42e0" for constrained baseline). No other
 * profile is offered as a fallback: with High first and the rest behind it, MediaMTX
 * answered Baseline (measured, v1.21), so an offer of several is not a choice.
 */
export function preferredH264(codecs: readonly RTCRtpCodec[], profile: string): RTCRtpCodec[] {
  return codecs.filter(
    (codec) =>
      codec.mimeType.toLowerCase() === "video/h264" &&
      /packetization-mode=1/.test(codec.sdpFmtpLine ?? "") &&
      profileLevelId(codec.sdpFmtpLine).startsWith(profile.toLowerCase()),
  );
}

const failureText = (status: number, statusText: string): string => {
  if (status === 401 || status === 403) return `The server refused the login (${String(status)}). Check the token in the Stream section.`;
  if (status === 404) return "The server has no WHIP endpoint at this address (404). Check Server and Stream path.";
  return `The server answered ${String(status)}${statusText === "" ? "" : ` ${statusText}`}.`;
};

export function createWhipPublisher(options: WhipPublisherOptions, deps: WhipPublisherDeps = browserWhipDeps()): WhipPublisher {
  let state: WhipState = "connecting";
  let error = "";
  let peer: RTCPeerConnection | null = null;
  let session: string | null = null;
  let timer: unknown = null;
  let keyTimer: unknown = null;
  let sender: RTCRtpSender | null = null;
  let stopped = false;
  let measured: WhipMeasured | null = null;
  let last: { bytes: number; at: number } | null = null;
  let timing: WhipTiming | null = null;
  let counted: { at: number; requested: number | undefined; drawn: number | undefined; source: number | undefined; encoded: number; sent: number; encodeSeconds: number | undefined; keyFrames: number } | null = null;
  const headers = (extra: Record<string, string> = {}): Record<string, string> =>
    options.token === undefined || options.token === "" ? extra : { ...extra, authorization: `Bearer ${options.token}` };

  const set = (next: WhipState, why: string): void => {
    if (state === next && error === why) return;
    state = next;
    error = why;
    options.onChange();
  };

  const endSession = (url: string): void => {
    // keepalive: also delivered when the page is going away (stop() on pagehide).
    void deps.fetch(url, { method: "DELETE", headers: headers(), keepalive: true }).catch(() => undefined);
  };

  /*
   * A key frame on a clock. A WebRTC encoder sends one only when asked, and MediaMTX asks
   * about every 2 s (measured, v1.21); a receiver that wants a full picture more often
   * than that gets it from here.
   */
  const keyFrames = (pc: RTCPeerConnection): void => {
    if (options.keyFrameSeconds <= 0) return;
    keyTimer = deps.setTimeout(() => {
      keyTimer = null;
      if (pc !== peer || sender === null) return;
      if (state === "live") {
        void sender
          .setParameters(sender.getParameters(), { encodingOptions: [{ keyFrame: true }] } as RTCSetParameterOptions)
          .catch(() => undefined);
      }
      keyFrames(pc);
    }, options.keyFrameSeconds * 1000);
  };

  const close = (): void => {
    const current = peer;
    peer = null;
    sender = null;
    if (keyTimer !== null) deps.clearTimeout(keyTimer);
    keyTimer = null;
    current?.close();
    if (session !== null) endSession(session);
    session = null;
    measured = null;
    last = null;
    timing = null;
    counted = null;
  };

  const retry = (why: string): void => {
    if (stopped) return;
    close();
    set("retrying", why);
    if (timer !== null) return;
    timer = deps.setTimeout(() => {
      timer = null;
      void connect();
    }, WHIP_RETRY_MS);
  };

  const gathered = (pc: RTCPeerConnection): Promise<void> =>
    new Promise((resolve) => {
      if (pc.iceGatheringState === "complete") {
        resolve();
        return;
      }
      const wait = deps.setTimeout(resolve, ICE_GATHER_MS);
      pc.addEventListener("icegatheringstatechange", () => {
        if (pc.iceGatheringState !== "complete") return;
        deps.clearTimeout(wait);
        resolve();
      });
    });

  async function connect(): Promise<void> {
    if (stopped) return;
    set("connecting", "");
    const video = options.stream.getVideoTracks()[0];
    if (video === undefined) {
      retry("The stream has no video track.");
      return;
    }
    const h264 = preferredH264(deps.capabilities("video"), options.profile);
    if (h264.length === 0) {
      retry("This browser has no WebRTC encoder for this H.264 profile. Choose another H.264 profile.");
      return;
    }
    const pc = deps.createPeer();
    peer = pc;
    try {
      // "motion", and the frame rate kept: under "detail" with the size kept, the sender paid for every key frame
      // (ten times a frame's budget at 1080p) by dropping the frames after it, a stall of 100 to 700 ms each time
      // (measured 2026-11-17, T1815b).
      video.contentHint = "motion";
      const transceiver = pc.addTransceiver(video, {
        direction: "sendonly",
        streams: [options.stream],
        sendEncodings: [{ maxBitrate: options.kbps * 1000 }],
      });
      const parameters = transceiver.sender.getParameters();
      parameters.degradationPreference = "maintain-framerate";
      await transceiver.sender.setParameters(parameters);
      transceiver.setCodecPreferences(h264);
      sender = transceiver.sender;
      keyFrames(pc);
      for (const audio of options.stream.getAudioTracks()) {
        const sound = pc.addTransceiver(audio, { direction: "sendonly", streams: [options.stream] });
        sound.setCodecPreferences(deps.capabilities("audio").filter((codec) => codec.mimeType.toLowerCase() === "audio/opus"));
      }
      pc.addEventListener("connectionstatechange", () => {
        if (pc !== peer) return;
        if (pc.connectionState === "connected") set("live", "");
        else if (pc.connectionState === "failed" || pc.connectionState === "disconnected" || pc.connectionState === "closed") {
          retry(`The connection to the server ${pc.connectionState === "failed" ? "failed" : "was lost"}.`);
        }
      });
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      let response: Response;
      try {
        response = await deps.fetch(options.url, {
          method: "POST",
          headers: headers({ "content-type": "application/sdp" }),
          body: pc.localDescription?.sdp ?? "",
        });
      } catch {
        // A TypeError with no detail: unreachable, refused by CORS, or mixed content.
        throw new Error(`Could not reach ${new URL(options.url).origin}. Is the server running, and does it allow this page (CORS, https)?`);
      }
      const location = response.headers.get("location");
      const made = location === null ? null : new URL(location, options.url).href;
      if (!response.ok) throw new Error(failureText(response.status, response.statusText));
      const answer = await response.text();
      // Stopped or replaced during the exchange: do not leave the session behind.
      if (pc !== peer) {
        if (made !== null) endSession(made);
        return;
      }
      session = made;
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
    } catch (failure) {
      if (pc === peer) retry(failure instanceof Error ? failure.message : String(failure));
    }
  }

  void connect();

  return {
    get state() {
      return state;
    },
    get error() {
      return error;
    },
    get measured() {
      return measured;
    },
    get timing() {
      return timing;
    },
    async sample(requested, drawn) {
      const pc = peer;
      if (pc === null || state !== "live") return;
      const report = await pc.getStats();
      if (pc !== peer) return;
      type Sent = {
        type?: string; kind?: string; codecId?: string; bytesSent?: number; framesPerSecond?: number; frameWidth?: number; frameHeight?: number;
        framesEncoded?: number; framesSent?: number; totalEncodeTime?: number; keyFramesEncoded?: number; qualityLimitationReason?: string;
        frames?: number; roundTripTime?: number; currentRoundTripTime?: number; nominated?: boolean; state?: string;
      };
      // T2032b: the counters the timing is cut from, wherever in the report they sit.
      let source: number | undefined;
      let receiverRtt: number | undefined;
      let pairRtt: number | undefined;
      report.forEach((entry: Sent) => {
        if (entry.type === "media-source" && entry.kind === "video") source = entry.frames;
        else if (entry.type === "remote-inbound-rtp" && entry.kind === "video") receiverRtt = entry.roundTripTime;
        else if (entry.type === "candidate-pair" && entry.nominated === true && entry.state === "succeeded") pairRtt = entry.currentRoundTripTime;
      });
      report.forEach((entry: Sent) => {
        if (entry.type !== "outbound-rtp" || entry.kind !== "video") return;
        {
          const at = deps.now();
          const now = { at, requested, drawn, source, encoded: entry.framesEncoded ?? 0, sent: entry.framesSent ?? 0, encodeSeconds: entry.totalEncodeTime, keyFrames: entry.keyFramesEncoded ?? 0 };
          const before = counted;
          counted = now;
          if (before !== null && at > before.at) {
            const seconds = (at - before.at) / 1000;
            const rate = (after: number | undefined, earlier: number | undefined): number | null =>
              after === undefined || earlier === undefined ? null : (after - earlier) / seconds;
            const encoded = now.encoded - before.encoded;
            const sourceFps = rate(now.source, before.source);
            const rtt = receiverRtt ?? pairRtt;
            timing = {
              drawnFps: rate(now.drawn, before.drawn),
              requestedFps: rate(now.requested, before.requested),
              sourceFps,
              encodedFps: encoded / seconds,
              sentFps: (now.sent - before.sent) / seconds,
              droppedFps: sourceFps === null ? null : Math.max(0, sourceFps - encoded / seconds),
              encodeMs: now.encodeSeconds === undefined || before.encodeSeconds === undefined || encoded <= 0 ? null : ((now.encodeSeconds - before.encodeSeconds) * 1000) / encoded,
              limitation: entry.qualityLimitationReason ?? "",
              rttMs: rtt === undefined ? null : rtt * 1000,
              keyFrames: now.keyFrames - before.keyFrames,
            };
          }
        }
        const codec = entry.codecId === undefined ? undefined : (report.get(entry.codecId) as { sdpFmtpLine?: string } | undefined);
        const at = deps.now();
        const bytes = entry.bytesSent ?? 0;
        if (last !== null && at > last.at) {
          measured = {
            width: entry.frameWidth ?? 0,
            height: entry.frameHeight ?? 0,
            fps: entry.framesPerSecond ?? 0,
            kbps: Math.round(((bytes - last.bytes) * 8) / (at - last.at)),
            profile: profileLevelId(codec?.sdpFmtpLine),
          };
          options.onChange();
        }
        last = { bytes, at };
      });
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer !== null) deps.clearTimeout(timer);
      timer = null;
      close();
      set("stopped", "");
    },
  };
}
