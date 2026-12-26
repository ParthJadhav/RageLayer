// Only engine-traced islands can take this path. Public carveShape accepts
// arbitrary mutable paths, including ones that disagree with the topology.
export const carveIsland = Symbol("carveIsland");

export function polygonBounds(points: number[]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < points.length; i += 2) {
    minX = Math.min(minX, points[i]);
    minY = Math.min(minY, points[i + 1]);
    maxX = Math.max(maxX, points[i]);
    maxY = Math.max(maxY, points[i + 1]);
  }
  return { minX, minY, maxX, maxY };
}

export function appendPoly(path: Path2D, cell: number[]) {
  path.moveTo(cell[0], cell[1]);
  for (let i = 2; i < cell.length; i += 2) path.lineTo(cell[i], cell[i + 1]);
  path.closePath();
}
