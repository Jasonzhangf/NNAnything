export function trSym5ExecLocal(x: number): number { return x + 5; }
export class TrCls5Svc {
  run(v: number): number { return this.step(v) + trSym5ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
