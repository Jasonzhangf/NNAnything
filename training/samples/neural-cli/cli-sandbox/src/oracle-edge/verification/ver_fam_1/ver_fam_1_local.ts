export function verSym1ExecLocal(x: number): number { return x + 5; }
export class VerCls1Svc {
  run(v: number): number { return this.step(v) + verSym1ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
