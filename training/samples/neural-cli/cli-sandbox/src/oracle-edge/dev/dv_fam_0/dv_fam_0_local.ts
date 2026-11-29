export function dvSym0ExecLocal(x: number): number { return x + 5; }
export class DvCls0Svc {
  run(v: number): number { return this.step(v) + dvSym0ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
