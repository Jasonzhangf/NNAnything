export function shadConst_ver_fam_3(): number { const verSym3Exec = 10; return verSym3Exec + 1; }
export function shadParam_ver_fam_3(verSym3Exec: number): number { return verSym3Exec * 2; }
export function shadCb_ver_fam_3(items: Array<{ id: number }>): number[] { return items.map((verSym3Exec) => verSym3Exec.id + 1); }
export function callPriv_ver_fam_3(): number { return (globalThis as any).verSym3Priv(1); }
