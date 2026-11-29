export function trSym10ExecLocal(x: number): number { return x + 5; }
export class TrCls10Svc {
  run(v: number): number { return this.step(v) + trSym10ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
