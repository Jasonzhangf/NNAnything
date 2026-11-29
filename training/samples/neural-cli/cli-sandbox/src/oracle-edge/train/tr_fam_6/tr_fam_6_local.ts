export function trSym6ExecLocal(x: number): number { return x + 5; }
export class TrCls6Svc {
  run(v: number): number { return this.step(v) + trSym6ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
