// Where the map furniture goes: each box takes the lowest, then right-most,
// free spot that touches nothing else on screen (legends, stats overlay, info
// card, open windows). The same things on screen always give the same layout.
// Pure geometry; rectangles are { x, y, w, h } in CSS pixels.

const overlaps = (a, b, gap) => a.x < b.x + b.w + gap && a.x + a.w + gap > b.x && a.y < b.y + b.h + gap && a.y + a.h + gap > b.y;

function findSpot(box, taken, area, gap) {
  // The lowest, right-most free position always rests against the area's edge
  // or against another box, so only those corners need trying.
  const xs = [area.x1 - box.w, ...taken.map((o) => o.x - gap - box.w)].filter((x) => x >= area.x0 && x + box.w <= area.x1);
  const ys = [area.y1 - box.h, ...taken.map((o) => o.y - gap - box.h)].filter((y) => y >= area.y0 && y + box.h <= area.y1);
  xs.sort((a, b) => b - a);
  ys.sort((a, b) => b - a);
  for (const y of ys) {
    for (const x of xs) {
      const spot = { x, y, w: box.w, h: box.h };
      if (!taken.some((o) => overlaps(spot, o, gap - 0.01))) return spot;
    }
  }
  return null;
}

/**
 * boxes: [{ id, w, h }] in order of importance. Obstacles may carry
 * { soft: true } for things drawn on top of the furniture (windows, the info
 * card): if the screen is too full, a box may slide underneath those.
 * Returns { id: { x, y, w, h } | null }; null = no room at all.
 */
export function placeBoxes(boxes, obstacles, area, gap = 8) {
  const placed = [];
  const out = {};
  const hard = obstacles.filter((o) => !o.soft);
  for (const box of boxes) {
    const spot = findSpot(box, [...obstacles, ...placed], area, gap) ?? findSpot(box, [...hard, ...placed], area, gap);
    out[box.id] = spot;
    if (spot) placed.push(spot);
  }
  return out;
}
