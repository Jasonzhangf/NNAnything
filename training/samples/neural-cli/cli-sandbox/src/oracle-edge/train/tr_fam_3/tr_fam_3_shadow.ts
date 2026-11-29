export function shadConst_tr_fam_3(): number { const trSym3Exec = 10; return trSym3Exec + 1; }
export function shadParam_tr_fam_3(trSym3Exec: number): number { return trSym3Exec * 2; }
export function shadCb_tr_fam_3(items: Array<{ id: number }>): number[] { return items.map((trSym3Exec) => trSym3Exec.id + 1); }
export function callPriv_tr_fam_3(): number { return (globalThis as any).trSym3Priv(1); }
