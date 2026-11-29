export function trSym11ExecLocal(x: number): number { return x + 5; }
export class TrCls11Svc {
  run(v: number): number { return this.step(v) + trSym11ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
