import { trSym11Exec, trAlt11Alias } from "./tr_fam_11_hub.js";
import * as tr_fam_11Ns from "./tr_fam_11_core.js";
export function callHub_tr_fam_11(n: number): number { return trSym11Exec(n); }
export function callAlias_tr_fam_11(n: number): number { return trAlt11Alias(n); }
export function callNs_tr_fam_11(n: number): number { return tr_fam_11Ns.trSym11Exec(n); }
export function callDyn_tr_fam_11(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym11Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_11(unk: any): number { return unk.trSym11Exec(3); }
export function callAmbig_tr_fam_11(): number { return (globalThis as any).trSym11Shared(4); }
