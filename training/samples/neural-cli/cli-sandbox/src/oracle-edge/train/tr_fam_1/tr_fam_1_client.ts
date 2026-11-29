import { trSym1Exec, trAlt1Alias } from "./tr_fam_1_hub.js";
import * as tr_fam_1Ns from "./tr_fam_1_core.js";
export function callHub_tr_fam_1(n: number): number { return trSym1Exec(n); }
export function callAlias_tr_fam_1(n: number): number { return trAlt1Alias(n); }
export function callNs_tr_fam_1(n: number): number { return tr_fam_1Ns.trSym1Exec(n); }
export function callDyn_tr_fam_1(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym1Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_1(unk: any): number { return unk.trSym1Exec(3); }
export function callAmbig_tr_fam_1(): number { return (globalThis as any).trSym1Shared(4); }
