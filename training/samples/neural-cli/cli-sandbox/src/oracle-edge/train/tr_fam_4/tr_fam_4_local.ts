export function trSym4ExecLocal(x: number): number { return x + 5; }
export class TrCls4Svc {
  run(v: number): number { return this.step(v) + trSym4ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
