export function shadConst_tr_fam_5(): number { const trSym5Exec = 10; return trSym5Exec + 1; }
export function shadParam_tr_fam_5(trSym5Exec: number): number { return trSym5Exec * 2; }
export function shadCb_tr_fam_5(items: Array<{ id: number }>): number[] { return items.map((trSym5Exec) => trSym5Exec.id + 1); }
export function callPriv_tr_fam_5(): number { return (globalThis as any).trSym5Priv(1); }
