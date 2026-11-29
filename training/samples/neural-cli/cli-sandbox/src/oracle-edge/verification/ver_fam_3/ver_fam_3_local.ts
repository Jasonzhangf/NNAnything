export function verSym3ExecLocal(x: number): number { return x + 5; }
export class VerCls3Svc {
  run(v: number): number { return this.step(v) + verSym3ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
