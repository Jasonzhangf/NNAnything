export function shadConst_ver_fam_2(): number { const verSym2Exec = 10; return verSym2Exec + 1; }
export function shadParam_ver_fam_2(verSym2Exec: number): number { return verSym2Exec * 2; }
export function shadCb_ver_fam_2(items: Array<{ id: number }>): number[] { return items.map((verSym2Exec) => verSym2Exec.id + 1); }
export function callPriv_ver_fam_2(): number { return (globalThis as any).verSym2Priv(1); }
