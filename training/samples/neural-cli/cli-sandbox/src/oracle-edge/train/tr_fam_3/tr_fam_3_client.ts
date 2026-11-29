import { trSym3Exec, trAlt3Alias } from "./tr_fam_3_hub.js";
import * as tr_fam_3Ns from "./tr_fam_3_core.js";
export function callHub_tr_fam_3(n: number): number { return trSym3Exec(n); }
export function callAlias_tr_fam_3(n: number): number { return trAlt3Alias(n); }
export function callNs_tr_fam_3(n: number): number { return tr_fam_3Ns.trSym3Exec(n); }
export function callDyn_tr_fam_3(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym3Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_3(unk: any): number { return unk.trSym3Exec(3); }
export function callAmbig_tr_fam_3(): number { return (globalThis as any).trSym3Shared(4); }
