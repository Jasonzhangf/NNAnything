export function shadConst_dv_fam_1(): number { const dvSym1Exec = 10; return dvSym1Exec + 1; }
export function shadParam_dv_fam_1(dvSym1Exec: number): number { return dvSym1Exec * 2; }
export function shadCb_dv_fam_1(items: Array<{ id: number }>): number[] { return items.map((dvSym1Exec) => dvSym1Exec.id + 1); }
export function callPriv_dv_fam_1(): number { return (globalThis as any).dvSym1Priv(1); }
