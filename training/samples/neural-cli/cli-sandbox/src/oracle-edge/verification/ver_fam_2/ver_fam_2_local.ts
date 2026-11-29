export function verSym2ExecLocal(x: number): number { return x + 5; }
export class VerCls2Svc {
  run(v: number): number { return this.step(v) + verSym2ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
