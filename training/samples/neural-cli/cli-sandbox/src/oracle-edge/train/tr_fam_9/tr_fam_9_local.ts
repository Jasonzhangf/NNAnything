export function trSym9ExecLocal(x: number): number { return x + 5; }
export class TrCls9Svc {
  run(v: number): number { return this.step(v) + trSym9ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
