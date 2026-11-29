import { trSym10Exec, trAlt10Alias } from "./tr_fam_10_hub.js";
import * as tr_fam_10Ns from "./tr_fam_10_core.js";
export function callHub_tr_fam_10(n: number): number { return trSym10Exec(n); }
export function callAlias_tr_fam_10(n: number): number { return trAlt10Alias(n); }
export function callNs_tr_fam_10(n: number): number { return tr_fam_10Ns.trSym10Exec(n); }
export function callDyn_tr_fam_10(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym10Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_10(unk: any): number { return unk.trSym10Exec(3); }
export function callAmbig_tr_fam_10(): number { return (globalThis as any).trSym10Shared(4); }
