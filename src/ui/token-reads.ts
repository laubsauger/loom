/**
 * A CSS TOKEN IS READ FROM THE DOM ONCE, NOT ONCE PER DRAW (T2052b).
 *
 * A canvas that paints with the design tokens (§V17: no literal colours) has to ask the
 * browser what `--signal` computes to, and `getComputedStyle(element).getPropertyValue()`
 * is that question. Asked inside a draw it is asked at the draw's rate: the Timeline pane
 * asked it once per key of every lane on every animation frame, 3 200 times a frame on a
 * show document with the pane's tab not even selected, and the profile of that show put
 * `getPropertyValue` at 4.7 % of all main-thread time.
 *
 * `readToken` answers from a per-element cache and asks the DOM again only after the
 * document's THEME may have changed. What can change a token's value:
 *
 *  - an attribute of the root element or the body (a theme class, a `data-theme`, an inline
 *    custom property: a floated pane's window receives its tokens exactly that way);
 *  - the document's style sheets: an element added to or removed from `<head>`, the text of
 *    a `<style>` rewritten (a dev server's hot update), a linked sheet finishing its load;
 *  - a media feature the sheets ask about (colour scheme, contrast, reduced motion);
 *  - the element moving to another document (a pane floated into its own window).
 *
 * Each of those bumps one counter per document, from one MutationObserver whose callback
 * is a microtask: a token read in the frame after a theme change is the new value. Every
 * token Loom defines lives on `:root` (`tokens.css`), so nothing between the root and the
 * canvas can change one; a token overridden on an ancestor in between would need that
 * ancestor watched too.
 *
 * An element that is not in a document computes nothing and is not cached.
 */

interface Theme {
  epoch: number;
}

interface Entry {
  theme: Theme;
  epoch: number;
  readonly values: Map<string, string>;
}

const themes = new WeakMap<Document, Theme>();
const entries = new WeakMap<Element, Entry>();

const THEME_MEDIA = ["(prefers-color-scheme: dark)", "(prefers-contrast: more)", "(prefers-reduced-motion: reduce)"] as const;

function themeOf(doc: Document): Theme {
  const known = themes.get(doc);
  if (known !== undefined) return known;
  const theme: Theme = { epoch: 0 };
  themes.set(doc, theme);
  const bump = (): void => {
    theme.epoch += 1;
  };
  const view = doc.defaultView;
  const Observer = view?.MutationObserver;
  if (Observer !== undefined) {
    const observer = new Observer(bump);
    observer.observe(doc.documentElement, { attributes: true });
    if (doc.body !== null) observer.observe(doc.body, { attributes: true });
    if (doc.head !== null) observer.observe(doc.head, { attributes: true, childList: true, characterData: true, subtree: true });
  }
  // `load` does not bubble; a linked sheet's is caught on its way down.
  doc.head?.addEventListener("load", bump, true);
  if (typeof view?.matchMedia === "function") {
    for (const query of THEME_MEDIA) view.matchMedia(query).addEventListener?.("change", bump);
  }
  return theme;
}

/**
 * What the custom property `property` (`--signal`) computes to on `element`, trimmed, and
 * `""` when it is not defined. See the file's head for when the DOM is asked.
 */
export function readToken(element: Element, property: string): string {
  const view = element.ownerDocument.defaultView;
  if (view === null) return "";
  if (!element.isConnected) return view.getComputedStyle(element).getPropertyValue(property).trim();
  const theme = themeOf(element.ownerDocument);
  let entry = entries.get(element);
  if (entry === undefined || entry.theme !== theme || entry.epoch !== theme.epoch) {
    entry = { theme, epoch: theme.epoch, values: new Map() };
    entries.set(element, entry);
  }
  const cached = entry.values.get(property);
  if (cached !== undefined) return cached;
  const value = view.getComputedStyle(element).getPropertyValue(property).trim();
  entry.values.set(property, value);
  return value;
}
