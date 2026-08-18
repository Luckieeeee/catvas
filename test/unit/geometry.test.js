import assert from "node:assert/strict";
import test from "node:test";

import {
  computeFitTransform,
  constrainViewportToPage,
  getVisibleWorldBounds,
  panViewport,
  resizeViewport,
  screenToWorld,
  worldToScreen,
  zoomViewport,
} from "../../dist/src/index.js";

const closeTo = (actual, expected) => {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} should equal ${expected}`);
};

test("panning moves the viewport camera in world units without changing zoom", () => {
  const initial = zoomViewport(computeFitTransform(800, 600, 4096, 4096), 2);
  const initialBounds = getVisibleWorldBounds(initial);
  const panned = panViewport(initial, 250, -125);
  const pannedBounds = getVisibleWorldBounds(panned);

  closeTo(pannedBounds.left, initialBounds.left + 250);
  closeTo(pannedBounds.top, initialBounds.top - 125);
  assert.equal(panned.scale, initial.scale);
  assert.equal(panned.viewportWidth, initial.viewportWidth);
  assert.equal(panned.pageWidth, initial.pageWidth);
});

test("zoom preserves the world point below its screen-space anchor", () => {
  const initial = computeFitTransform(800, 600, 4096, 4096);
  const anchor = { x: 625, y: 175 };
  const anchoredWorldPoint = screenToWorld(anchor, initial);
  const zoomed = zoomViewport(initial, 3, anchor);

  assert.deepEqual(worldToScreen(anchoredWorldPoint, zoomed), anchor);
  assert.equal(zoomed.scale, initial.scale * 3);
});

test("centered zoom is used when no anchor is supplied", () => {
  const initial = computeFitTransform(900, 500, 4096, 4096);
  const center = { x: 450, y: 250 };
  const worldCenter = screenToWorld(center, initial);
  const zoomed = zoomViewport(initial, 1.5);

  assert.deepEqual(worldToScreen(worldCenter, zoomed), center);
});

test("resizing retains zoom and the world point at the viewport center", () => {
  const initial = panViewport(
    zoomViewport(computeFitTransform(800, 600, 4096, 4096), 4),
    300,
    200,
  );
  const worldCenter = screenToWorld({ x: 400, y: 300 }, initial);
  const resized = resizeViewport(initial, 1200, 400);

  assert.equal(resized.scale, initial.scale);
  assert.deepEqual(worldToScreen(worldCenter, resized), { x: 600, y: 200 });
});

test("page constraints stop overscroll and center undersized axes", () => {
  const fit = computeFitTransform(800, 600, 4096, 4096);
  const zoomed = zoomViewport(fit, 2);
  const beyondTopLeft = constrainViewportToPage(panViewport(zoomed, -10000, -10000));
  const beyondBottomRight = constrainViewportToPage(panViewport(zoomed, 10000, 10000));

  assert.equal(beyondTopLeft.offsetX, 0);
  assert.equal(beyondTopLeft.offsetY, 0);
  assert.equal(beyondBottomRight.offsetX, 800 - 4096 * zoomed.scale);
  assert.equal(beyondBottomRight.offsetY, 600 - 4096 * zoomed.scale);

  const zoomedOut = constrainViewportToPage(zoomViewport(fit, 0.5));
  closeTo(zoomedOut.offsetX, (800 - 4096 * zoomedOut.scale) / 2);
  closeTo(zoomedOut.offsetY, (600 - 4096 * zoomedOut.scale) / 2);
});

test("invalid pan, zoom, and resize inputs are rejected", () => {
  const transform = computeFitTransform(800, 600, 4096, 4096);
  assert.throws(() => panViewport(transform, Number.NaN, 0), /deltaX/);
  assert.throws(() => zoomViewport(transform, 0), /factor/);
  assert.throws(() => zoomViewport(transform, Number.POSITIVE_INFINITY), /factor/);
  assert.throws(() => resizeViewport(transform, -1, 600), /viewportWidth/);
});
