export function shadConst_tr_fam_7(): number { const trSym7Exec = 10; return trSym7Exec + 1; }
export function shadParam_tr_fam_7(trSym7Exec: number): number { return trSym7Exec * 2; }
export function shadCb_tr_fam_7(items: Array<{ id: number }>): number[] { return items.map((trSym7Exec) => trSym7Exec.id + 1); }
export function callPriv_tr_fam_7(): number { return (globalThis as any).trSym7Priv(1); }
