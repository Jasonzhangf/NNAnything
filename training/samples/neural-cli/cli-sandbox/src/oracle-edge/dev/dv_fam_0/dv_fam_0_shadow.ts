export function shadConst_dv_fam_0(): number { const dvSym0Exec = 10; return dvSym0Exec + 1; }
export function shadParam_dv_fam_0(dvSym0Exec: number): number { return dvSym0Exec * 2; }
export function shadCb_dv_fam_0(items: Array<{ id: number }>): number[] { return items.map((dvSym0Exec) => dvSym0Exec.id + 1); }
export function callPriv_dv_fam_0(): number { return (globalThis as any).dvSym0Priv(1); }
