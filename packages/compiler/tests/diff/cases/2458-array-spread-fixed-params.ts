// An array of no known length spread over a function's fixed parameters (masonkit's JavaScript `cubicBezier(...named)`):
// each parameter takes its element, extra elements ignored.
function bezier(x1: number, y1: number, x2: number, y2: number): string {
  return [x1, y1, x2, y2].map((v) => v.toFixed(2)).join(',');
}
const CURVES: Record<string, number[]> = { ease: [0.25, 0.1, 0.25, 1], long: [1, 2, 3, 4, 5, 6] };
for (const k of ['ease', 'long', 'none']) {
  const named = CURVES[k];
  // @ts-expect-error JavaScript spreads any array
  console.log(k, named ? bezier(...named) : 'linear');
}
function pick(a: string, b: string): string {
  return a + '/' + b;
}
const parts = 'x y z'.split(' ');
// @ts-expect-error JavaScript spreads any array
console.log(pick(...parts));
const untyped: any = CURVES['ease'];
// @ts-expect-error JavaScript spreads any value it can iterate
console.log(bezier(...untyped));
