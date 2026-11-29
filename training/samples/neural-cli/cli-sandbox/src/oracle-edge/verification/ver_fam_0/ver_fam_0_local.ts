export function verSym0ExecLocal(x: number): number { return x + 5; }
export class VerCls0Svc {
  run(v: number): number { return this.step(v) + verSym0ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
