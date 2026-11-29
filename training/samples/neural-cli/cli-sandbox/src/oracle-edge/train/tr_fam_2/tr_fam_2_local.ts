export function trSym2ExecLocal(x: number): number { return x + 5; }
export class TrCls2Svc {
  run(v: number): number { return this.step(v) + trSym2ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
