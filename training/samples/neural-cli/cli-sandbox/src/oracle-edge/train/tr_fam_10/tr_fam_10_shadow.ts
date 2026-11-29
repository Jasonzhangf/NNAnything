export function shadConst_tr_fam_10(): number { const trSym10Exec = 10; return trSym10Exec + 1; }
export function shadParam_tr_fam_10(trSym10Exec: number): number { return trSym10Exec * 2; }
export function shadCb_tr_fam_10(items: Array<{ id: number }>): number[] { return items.map((trSym10Exec) => trSym10Exec.id + 1); }
export function callPriv_tr_fam_10(): number { return (globalThis as any).trSym10Priv(1); }
