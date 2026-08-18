/**
 * Single source of truth for colours used outside CSS.
 *
 * Canvas painting happens in JS, so those colours cannot be expressed as
 * stylesheet declarations. Instead of duplicating hex values here, we read the
 * design tokens declared on :root in styles/styles.css.
 */

const FALLBACKS = {
  "--canvas-backdrop": "#d5d0cd",
  "--canvas-page": "#fbf9ef",
  "--canvas-boundary": "#bdb5a8",
  "--canvas-preview-backdrop": "#e8e2d9",
  "--canvas-preview-shadow": "rgb(40 39 32 / 0.14)",
};

export function token(name) {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || FALLBACKS[name] || "";
}

export function canvasTheme() {
  return {
    backgroundColor: token("--canvas-backdrop"),
    pageColor: token("--canvas-page"),
    boundaryColor: token("--canvas-boundary"),
  };
}

export function previewTheme() {
  return {
    backdrop: token("--canvas-preview-backdrop"),
    page: token("--canvas-page"),
    shadow: token("--canvas-preview-shadow"),
  };
}
