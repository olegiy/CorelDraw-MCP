// Affine matrices are relative to the parent. Extrema must be found after
// transforming the actual Bezier points, not the corners of a local box.
export type Matrix = [number, number, number, number, number, number];
export type Box = { x0: number; y0: number; x1: number; y1: number };
type Point = { x: number; y: number };
export const identity: Matrix = [1, 0, 0, 1, 0, 0];

export function compose([a, b, c, d, x, y]: Matrix, [e, f, g, h, u, v]: Matrix): Matrix {
  return [a*e+c*f, b*e+d*f, a*g+c*h, b*g+d*h, a*u+c*v+x, b*u+d*v+y];
}

function transform([a, b, c, d, u, v]: Matrix, { x, y }: Point): Point {
  return { x: a*x+c*y+u, y: b*x+d*y+v };
}

export function union(a: Box | undefined, b: Box): Box {
  if (!a) return b;
  return { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) };
}

function include(box: Box | undefined, { x, y }: Point) {
  return union(box, { x0: x, y0: y, x1: x, y1: y });
}

export function rectBounds(rect: Box, matrix: Matrix, ellipse = false) {
  const { x0, y0, x1, y1 } = rect;
  const [a, b, c, d] = matrix;
  const { x, y } = transform(matrix, { x: (x0+x1)/2, y: (y0+y1)/2 });
  const w = (x1-x0)/2, h = (y1-y0)/2;
  const radius = (u: number, v: number) => ellipse ? Math.hypot(u*w, v*h) : Math.abs(u*w)+Math.abs(v*h);
  const dx = radius(a, c), dy = radius(b, d);
  return { x0: x-dx, y0: y-dy, x1: x+dx, y1: y+dy };
}

// Solve the derivative in one coordinate using consecutive control differences.
function roots(p: number, q: number, r: number, s?: number) {
  const u = q-p, v = r-q;
  if (s === undefined) return u === v ? [] : [u/(u-v)];
  const a = u-2*v+(s-r), b = 2*(v-u);
  if (a === 0) return b === 0 ? [] : [-u/b];
  const disc = b*b-4*a*u;
  if (disc < 0) return [];
  if (disc === 0) return [-b/(2*a)];
  const t = -0.5*(b+(b < 0 ? -1 : 1)*Math.sqrt(disc));
  return [t/a, u/t];
}

function curve(box: Box, p: Point, q: Point, r: Point, s?: Point) {
  let result = include(box, s ?? r);
  for (const axis of ['x', 'y'] as const) {
    for (const t of roots(p[axis], q[axis], r[axis], s?.[axis])) {
      if (!(t > 0 && t < 1)) continue;
      const u = 1-t;
      const at = (k: 'x' | 'y') => s
        ? u*u*u*p[k]+3*u*u*t*q[k]+3*u*t*t*r[k]+t*t*t*s[k]
        : u*u*p[k]+2*u*t*q[k]+t*t*r[k];
      result = include(result, { x: at('x'), y: at('y') });
    }
  }
  return result;
}

export function pathView(path: unknown, closed: boolean | undefined, matrix: Matrix) {
  if (!Array.isArray(path)) return { closed };
  let control: Box | undefined, bounds: Box | undefined;
  let start: Point | undefined, current: Point | undefined;
  for (const command of path) {
    if (command === 'ClosePath') {
      if (!start) return { closed };
      current = start;
      continue;
    }
    const points = command?.CurveTo ?? command?.QuadTo ?? [command?.MoveTo ?? command?.LineTo];
    const count = command?.CurveTo ? 3 : command?.QuadTo ? 2 : 1;
    if (!Array.isArray(points) || points.length !== count) return { closed };
    for (const p of points) {
      if (!Number.isFinite(p?.x) || !Number.isFinite(p?.y)) return { closed };
      control = include(control, p);
    }
    const first = transform(matrix, points[0]);
    if (command.MoveTo) {
      current = start = first;
      bounds = include(bounds, first);
    } else if (!current || !bounds) {
      return { closed };
    } else if (command.LineTo) {
      current = first;
      bounds = include(bounds, current);
    } else {
      const second = transform(matrix, points[1]);
      const third = count === 3 ? transform(matrix, points[2]) : undefined;
      bounds = curve(bounds, current, first, second, third);
      current = third ?? second;
    }
  }
  return { closed, commands: path.length, control_bounds_mm: control, bounds_mm: bounds };
}
