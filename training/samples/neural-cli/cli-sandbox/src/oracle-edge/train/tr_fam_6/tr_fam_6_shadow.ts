export function shadConst_tr_fam_6(): number { const trSym6Exec = 10; return trSym6Exec + 1; }
export function shadParam_tr_fam_6(trSym6Exec: number): number { return trSym6Exec * 2; }
export function shadCb_tr_fam_6(items: Array<{ id: number }>): number[] { return items.map((trSym6Exec) => trSym6Exec.id + 1); }
export function callPriv_tr_fam_6(): number { return (globalThis as any).trSym6Priv(1); }
