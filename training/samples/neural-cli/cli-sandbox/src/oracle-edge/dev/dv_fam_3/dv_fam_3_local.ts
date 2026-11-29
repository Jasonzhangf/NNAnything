export function dvSym3ExecLocal(x: number): number { return x + 5; }
export class DvCls3Svc {
  run(v: number): number { return this.step(v) + dvSym3ExecLocal(v); }
  private step(z: number): number { return z + 1; }
}
