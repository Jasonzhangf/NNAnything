export function trSym8ExecLocal(x: number): number { return x + 5; }
export class TrCls8Svc {
  run(v: number): number { return this.step(v) + trSym8ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
