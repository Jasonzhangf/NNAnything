import { trSym0Exec, trAlt0Alias } from "./tr_fam_0_hub.js";
import * as tr_fam_0Ns from "./tr_fam_0_core.js";
export function callHub_tr_fam_0(n: number): number { return trSym0Exec(n); }
export function callAlias_tr_fam_0(n: number): number { return trAlt0Alias(n); }
export function callNs_tr_fam_0(n: number): number { return tr_fam_0Ns.trSym0Exec(n); }
export function callDyn_tr_fam_0(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["trSym0Exec"](1) + tbl[k](2); }
export function callAny_tr_fam_0(unk: any): number { return unk.trSym0Exec(3); }
export function callAmbig_tr_fam_0(): number { return (globalThis as any).trSym0Shared(4); }
