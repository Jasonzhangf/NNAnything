import { trSym5Exec, trAlt5Alias } from "./tr_fam_5_hub.js";
import * as tr_fam_5Ns from "./tr_fam_5_core.js";
export function callHub_tr_fam_5(n: number): number { return trSym5Exec(n); }
export function callAlias_tr_fam_5(n: number): number { return trAlt5Alias(n); }
export function callNs_tr_fam_5(n: number): number { return tr_fam_5Ns.trSym5Exec(n); }
export function callDyn_tr_fam_5(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym5Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_5(unk: any): number { return unk.trSym5Exec(3); }
export function callAmbig_tr_fam_5(): number { return (globalThis as any).trSym5Shared(4); }
