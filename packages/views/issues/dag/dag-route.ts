import type { DagPoint } from "./dag-scene";

export function dagRouteMidpoint(points: readonly DagPoint[]): DagPoint {
  const lengths = points.slice(1).map((p, i) => Math.hypot(p.x - points[i]!.x, p.y - points[i]!.y));
  let remaining = lengths.reduce((sum, length) => sum + length, 0) / 2;
  for (let i = 0; i < lengths.length; i++) {
    const length = lengths[i]!;
    if (length && remaining <= length) {
      const a = points[i]!,
        b = points[i + 1]!,
        f = remaining / length;
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
    }
    remaining -= length;
  }
  return points[0] ?? { x: 0, y: 0 };
}
