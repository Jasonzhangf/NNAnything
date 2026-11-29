export function shadConst_tr_fam_11(): number { const trSym11Exec = 10; return trSym11Exec + 1; }
export function shadParam_tr_fam_11(trSym11Exec: number): number { return trSym11Exec * 2; }
export function shadCb_tr_fam_11(items: Array<{ id: number }>): number[] { return items.map((trSym11Exec) => trSym11Exec.id + 1); }
export function callPriv_tr_fam_11(): number { return (globalThis as any).trSym11Priv(1); }
