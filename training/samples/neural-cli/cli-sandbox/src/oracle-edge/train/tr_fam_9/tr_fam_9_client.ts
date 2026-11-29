import { trSym9Exec, trAlt9Alias } from "./tr_fam_9_hub.js";
import * as tr_fam_9Ns from "./tr_fam_9_core.js";
export function callHub_tr_fam_9(n: number): number { return trSym9Exec(n); }
export function callAlias_tr_fam_9(n: number): number { return trAlt9Alias(n); }
export function callNs_tr_fam_9(n: number): number { return tr_fam_9Ns.trSym9Exec(n); }
export function callDyn_tr_fam_9(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym9Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_9(unk: any): number { return unk.trSym9Exec(3); }
export function callAmbig_tr_fam_9(): number { return (globalThis as any).trSym9Shared(4); }
