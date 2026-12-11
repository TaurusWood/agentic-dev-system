export interface Ctx {
  id: string;
}

// Positive cases (> 4 effective parameters under countThis: "except-void")
export function fnDeclFive(a: number, b: number, c: number, d: number, e: number) {
  return a + b + c + d + e;
}

export function fnThisNonVoid(this: Ctx, a: number, b: number, c: number, d: number) {
  return `${this.id}:${a + b + c + d}`;
}

export function fnThisVoidFive(this: void, a: number, b: number, c: number, d: number, e: number) {
  return a + b + c + d + e;
}

export const fnExprFive = function namedExpr(
  a = 1,
  [b]: [number] = [2],
  { c }: { c: number } = { c: 3 },
  d = 4,
  ...rest: number[]
) {
  return a + b + c + d + rest.length;
};

export const arrowFive = (
  a: number,
  b = 2,
  { c }: { c: number } = { c: 3 },
  [d]: [number] = [4],
  ...rest: number[]
) => a + b + c + d + rest.length;

export declare function ambientFive(a: number, b: number, c: number, d: number, e: number): void;

export function overloadMix(a: number, b: number, c: number, d: number, e: number): number;
export function overloadMix(a: number, b: number, c: number, d?: number): number {
  return a + b + c + (d ?? 0);
}

export type FnTypeFive = (a: number, b: number, c: number, d: number, e: number) => void;

export class Widget {
  constructor(a: number, b: number, c: number, d: number, e: number) {
    void [a, b, c, d, e];
  }

  update(a: number, b: number, c: number, d: number, e: number) {
    return a + b + c + d + e;
  }
}

export const bag = {
  build(a: number, b: number, c: number, d: number, e: number) {
    return a + b + c + d + e;
  },
};

// Negative cases (<= 4 effective parameters under countThis: "except-void")
export function fnThisVoidFour(this: void, a: number, b: number, c: number, d: number) {
  return a + b + c + d;
}

export const fnExprFour = function (
  a = 1,
  [b]: [number] = [2],
  { c }: { c: number } = { c: 3 },
  ...rest: number[]
) {
  return a + b + c + rest.length;
};

export const arrowFour = (a: number, b: number, c: number, d: number) => a + b + c + d;

export declare function ambientFour(this: void, a: number, b: number, c: number, d: number): void;

export type FnTypeFour = (this: void, a: number, b: number, c: number, d: number) => void;
