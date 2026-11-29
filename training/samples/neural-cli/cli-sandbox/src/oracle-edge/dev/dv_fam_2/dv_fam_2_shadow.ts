export function shadConst_dv_fam_2(): number { const dvSym2Exec = 10; return dvSym2Exec + 1; }
export function shadParam_dv_fam_2(dvSym2Exec: number): number { return dvSym2Exec * 2; }
export function shadCb_dv_fam_2(items: Array<{ id: number }>): number[] { return items.map((dvSym2Exec) => dvSym2Exec.id + 1); }
export function callPriv_dv_fam_2(): number { return (globalThis as any).dvSym2Priv(1); }
