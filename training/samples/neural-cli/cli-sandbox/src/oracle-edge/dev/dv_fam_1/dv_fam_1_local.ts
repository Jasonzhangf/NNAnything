export function dvSym1ExecLocal(x: number): number { return x + 5; }
export class DvCls1Svc {
  run(v: number): number { return this.step(v) + dvSym1ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
