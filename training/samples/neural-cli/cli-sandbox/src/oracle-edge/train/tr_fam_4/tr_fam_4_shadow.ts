export function shadConst_tr_fam_4(): number { const trSym4Exec = 10; return trSym4Exec + 1; }
export function shadParam_tr_fam_4(trSym4Exec: number): number { return trSym4Exec * 2; }
export function shadCb_tr_fam_4(items: Array<{ id: number }>): number[] { return items.map((trSym4Exec) => trSym4Exec.id + 1); }
export function callPriv_tr_fam_4(): number { return (globalThis as any).trSym4Priv(1); }
