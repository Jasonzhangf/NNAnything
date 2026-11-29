export function shadConst_tr_fam_2(): number { const trSym2Exec = 10; return trSym2Exec + 1; }
export function shadParam_tr_fam_2(trSym2Exec: number): number { return trSym2Exec * 2; }
export function shadCb_tr_fam_2(items: Array<{ id: number }>): number[] { return items.map((trSym2Exec) => trSym2Exec.id + 1); }
export function callPriv_tr_fam_2(): number { return (globalThis as any).trSym2Priv(1); }
