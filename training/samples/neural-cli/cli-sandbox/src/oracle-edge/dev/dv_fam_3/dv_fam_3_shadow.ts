export function shadConst_dv_fam_3(): number { const dvSym3Exec = 10; return dvSym3Exec + 1; }
export function shadParam_dv_fam_3(dvSym3Exec: number): number { return dvSym3Exec * 2; }
export function shadCb_dv_fam_3(items: Array<{ id: number }>): number[] { return items.map((dvSym3Exec) => dvSym3Exec.id + 1); }
export function callPriv_dv_fam_3(): number { return (globalThis as any).dvSym3Priv(1); }
