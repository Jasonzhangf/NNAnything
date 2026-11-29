export function dvSym2ExecLocal(x: number): number { return x + 5; }
export class DvCls2Svc {
  run(v: number): number { return this.step(v) + dvSym2ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
