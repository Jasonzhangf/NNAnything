export function trSym0ExecLocal(x: number): number { return x + 5; }
export class TrCls0Svc {
  run(v: number): number { return this.step(v) + trSym0ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
