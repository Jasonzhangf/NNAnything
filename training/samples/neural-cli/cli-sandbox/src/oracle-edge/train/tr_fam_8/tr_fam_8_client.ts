import { trSym8Exec, trAlt8Alias } from "./tr_fam_8_hub.js";
import * as tr_fam_8Ns from "./tr_fam_8_core.js";
export function callHub_tr_fam_8(n: number): number { return trSym8Exec(n); }
export function callAlias_tr_fam_8(n: number): number { return trAlt8Alias(n); }
export function callNs_tr_fam_8(n: number): number { return tr_fam_8Ns.trSym8Exec(n); }
export function callDyn_tr_fam_8(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym8Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_8(unk: any): number { return unk.trSym8Exec(3); }
export function callAmbig_tr_fam_8(): number { return (globalThis as any).trSym8Shared(4); }
