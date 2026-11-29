export function shadConst_tr_fam_0(): number { const trSym0Exec = 10; return trSym0Exec + 1; }
export function shadParam_tr_fam_0(trSym0Exec: number): number { return trSym0Exec * 2; }
export function shadCb_tr_fam_0(items: Array<{ id: number }>): number[] { return items.map((trSym0Exec) => trSym0Exec.id + 1); }
export function callPriv_tr_fam_0(): number { return (globalThis as any).trSym0Priv(1); }
