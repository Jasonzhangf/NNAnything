import { trSym4Exec, trAlt4Alias } from "./tr_fam_4_hub.js";
import * as tr_fam_4Ns from "./tr_fam_4_core.js";
export function callHub_tr_fam_4(n: number): number { return trSym4Exec(n); }
export function callAlias_tr_fam_4(n: number): number { return trAlt4Alias(n); }
export function callNs_tr_fam_4(n: number): number { return tr_fam_4Ns.trSym4Exec(n); }
export function callDyn_tr_fam_4(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym4Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_4(unk: any): number { return unk.trSym4Exec(3); }
export function callAmbig_tr_fam_4(): number { return (globalThis as any).trSym4Shared(4); }
