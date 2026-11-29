import { trSym2Exec, trAlt2Alias } from "./tr_fam_2_hub.js";
import * as tr_fam_2Ns from "./tr_fam_2_core.js";
export function callHub_tr_fam_2(n: number): number { return trSym2Exec(n); }
export function callAlias_tr_fam_2(n: number): number { return trAlt2Alias(n); }
export function callNs_tr_fam_2(n: number): number { return tr_fam_2Ns.trSym2Exec(n); }
export function callDyn_tr_fam_2(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym2Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_2(unk: any): number { return unk.trSym2Exec(3); }
export function callAmbig_tr_fam_2(): number { return (globalThis as any).trSym2Shared(4); }
