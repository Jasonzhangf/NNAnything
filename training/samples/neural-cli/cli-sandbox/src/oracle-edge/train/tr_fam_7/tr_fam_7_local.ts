export function trSym7ExecLocal(x: number): number { return x + 5; }
export class TrCls7Svc {
  run(v: number): number { return this.step(v) + trSym7ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
