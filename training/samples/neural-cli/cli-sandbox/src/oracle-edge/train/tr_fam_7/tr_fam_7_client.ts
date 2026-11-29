import { trSym7Exec, trAlt7Alias } from "./tr_fam_7_hub.js";
import * as tr_fam_7Ns from "./tr_fam_7_core.js";
export function callHub_tr_fam_7(n: number): number { return trSym7Exec(n); }
export function callAlias_tr_fam_7(n: number): number { return trAlt7Alias(n); }
export function callNs_tr_fam_7(n: number): number { return tr_fam_7Ns.trSym7Exec(n); }
export function callDyn_tr_fam_7(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym7Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_7(unk: any): number { return unk.trSym7Exec(3); }
export function callAmbig_tr_fam_7(): number { return (globalThis as any).trSym7Shared(4); }
