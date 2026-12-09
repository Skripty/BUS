/** Geometry-direction decisions shared with the automated test suite. */
export function bearingDifference(a, b) {
  return Math.abs(((Number(a) - Number(b) + 540) % 360) - 180);
}

/**
 * Choose the shape orientation that best follows the GTFS stop_sequence.
 * `score` is the dynamic-programming score (stop fit + transition penalties);
 * `endpointWaste` breaks ties by avoiding unused shape length before/after stops.
 */
export function chooseShapeOrientation(forward, backward) {
  if (!forward) return backward || null;
  if (!backward) return forward;
  const scoreGap = Math.abs(forward.score - backward.score);
  if (scoreGap > 1) return backward.score < forward.score ? backward : forward;
  return backward.endpointWaste < forward.endpointWaste ? backward : forward;
}
