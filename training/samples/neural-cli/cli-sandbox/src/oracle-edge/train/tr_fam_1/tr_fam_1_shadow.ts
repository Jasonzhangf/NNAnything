export function shadConst_tr_fam_1(): number { const trSym1Exec = 10; return trSym1Exec + 1; }
export function shadParam_tr_fam_1(trSym1Exec: number): number { return trSym1Exec * 2; }
export function shadCb_tr_fam_1(items: Array<{ id: number }>): number[] { return items.map((trSym1Exec) => trSym1Exec.id + 1); }
export function callPriv_tr_fam_1(): number { return (globalThis as any).trSym1Priv(1); }
