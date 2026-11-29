export function shadConst_tr_fam_9(): number { const trSym9Exec = 10; return trSym9Exec + 1; }
export function shadParam_tr_fam_9(trSym9Exec: number): number { return trSym9Exec * 2; }
export function shadCb_tr_fam_9(items: Array<{ id: number }>): number[] { return items.map((trSym9Exec) => trSym9Exec.id + 1); }
export function callPriv_tr_fam_9(): number { return (globalThis as any).trSym9Priv(1); }
