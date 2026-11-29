export function trSym1ExecLocal(x: number): number { return x + 5; }
export class TrCls1Svc {
  run(v: number): number { return this.step(v) + trSym1ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
