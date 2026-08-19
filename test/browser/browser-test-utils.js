export function createWorldStroke({ canvas, transform, worldToScreen }) {
  const rect = canvas.getBoundingClientRect();
  const dispatch = (type, point, pointerId) => {
    const screen = worldToScreen(point, transform);
    canvas.dispatchEvent(new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId,
      pointerType: "mouse",
      button: 0,
      clientX: rect.left + screen.x,
      clientY: rect.top + screen.y,
    }));
  };
  return (points, pointerId) => {
    dispatch("pointerdown", points[0], pointerId);
    for (const point of points.slice(1)) dispatch("pointermove", point, pointerId);
    dispatch("pointerup", points.at(-1), pointerId);
  };
}