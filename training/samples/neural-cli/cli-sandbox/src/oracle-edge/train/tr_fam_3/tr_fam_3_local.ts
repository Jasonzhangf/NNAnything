export function trSym3ExecLocal(x: number): number { return x + 5; }
export class TrCls3Svc {
  run(v: number): number { return this.step(v) + trSym3ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
