export function shadConst_tr_fam_8(): number { const trSym8Exec = 10; return trSym8Exec + 1; }
export function shadParam_tr_fam_8(trSym8Exec: number): number { return trSym8Exec * 2; }
export function shadCb_tr_fam_8(items: Array<{ id: number }>): number[] { return items.map((trSym8Exec) => trSym8Exec.id + 1); }
export function callPriv_tr_fam_8(): number { return (globalThis as any).trSym8Priv(1); }
