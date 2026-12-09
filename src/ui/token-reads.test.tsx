// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readToken } from "./token-reads.ts";

/**
 * T2052b — a canvas that paints with the design tokens asked the browser for each one on
 * every draw: on the show document that was 3 200 `getComputedStyle` calls per animation
 * frame from the Timeline pane alone. These count the QUESTION (how often the DOM is
 * asked), because a test of the returned colour alone passes with the read left in every
 * draw, and they hold the other half: a theme change must still reach the canvas.
 *
 * The theme is a real style sheet in the document's head, read through the real
 * `getComputedStyle`; the spy only counts.
 */
let sheet: HTMLStyleElement;
let canvas: HTMLCanvasElement;
let asked: { mock: { calls: unknown[] }; mockRestore: () => void };

/** A MutationObserver's callback is a microtask: what "the frame after the change" means here. */
const nextFrame = (): Promise<void> => Promise.resolve();

beforeEach(() => {
  sheet = document.createElement("style");
  sheet.textContent = "canvas { --signal: teal; --line: gray; } :root[data-theme='light'] canvas { --signal: orange; }";
  document.head.append(sheet);
  canvas = document.createElement("canvas");
  document.body.append(canvas);
  asked = vi.spyOn(window, "getComputedStyle");
});

afterEach(() => {
  asked.mockRestore();
  sheet.remove();
  canvas.remove();
  document.documentElement.removeAttribute("data-theme");
});

describe("readToken (T2052b)", () => {
  it("asks the DOM once per token, however many draws read it", () => {
    for (let draw = 0; draw < 60; draw += 1) {
      expect(readToken(canvas, "--signal")).toBe("teal");
      expect(readToken(canvas, "--line")).toBe("gray");
    }
    expect(asked).toHaveBeenCalledTimes(2);
  });

  it("a token that is not defined is remembered as undefined, not asked for again", () => {
    for (let draw = 0; draw < 60; draw += 1) expect(readToken(canvas, "--no-such-token")).toBe("");
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("follows a theme attribute on the root element", async () => {
    expect(readToken(canvas, "--signal")).toBe("teal");
    document.documentElement.setAttribute("data-theme", "light");
    await nextFrame();
    expect(readToken(canvas, "--signal")).toBe("orange");
    // And the new answer is kept: one question per theme, not one per draw after it.
    const after = asked.mock.calls.length;
    for (let draw = 0; draw < 60; draw += 1) readToken(canvas, "--signal");
    expect(asked).toHaveBeenCalledTimes(after);
  });

  it("follows a style sheet rewritten in place and one added to the head", async () => {
    expect(readToken(canvas, "--signal")).toBe("teal");
    sheet.textContent = "canvas { --signal: navy; }";
    await nextFrame();
    expect(readToken(canvas, "--signal")).toBe("navy");

    const added = document.createElement("style");
    added.textContent = "canvas { --signal: lime; }";
    document.head.append(added);
    await nextFrame();
    expect(readToken(canvas, "--signal")).toBe("lime");
    added.remove();
    await nextFrame();
    expect(readToken(canvas, "--signal")).toBe("navy");
  });

  it("each element has its own answer", () => {
    const other = document.createElement("div");
    document.body.append(other);
    expect(readToken(canvas, "--signal")).toBe("teal");
    expect(readToken(other, "--signal")).toBe("");
    other.remove();
  });

  it("an element outside the document is asked every time: what it computes is not worth keeping", () => {
    const loose = document.createElement("canvas");
    readToken(loose, "--signal");
    readToken(loose, "--signal");
    expect(asked).toHaveBeenCalledTimes(2);
    // Once it is in the document it is asked once more, and then kept.
    document.body.append(loose);
    expect(readToken(loose, "--signal")).toBe("teal");
    expect(readToken(loose, "--signal")).toBe("teal");
    expect(asked).toHaveBeenCalledTimes(3);
    loose.remove();
  });
});
