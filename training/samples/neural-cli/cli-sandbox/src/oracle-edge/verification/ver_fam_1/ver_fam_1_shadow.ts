export function shadConst_ver_fam_1(): number { const verSym1Exec = 10; return verSym1Exec + 1; }
export function shadParam_ver_fam_1(verSym1Exec: number): number { return verSym1Exec * 2; }
export function shadCb_ver_fam_1(items: Array<{ id: number }>): number[] { return items.map((verSym1Exec) => verSym1Exec.id + 1); }
export function callPriv_ver_fam_1(): number { return (globalThis as any).verSym1Priv(1); }
