import { dvSym2Exec, dvAlt2Alias } from "./dv_fam_2_hub.js";
import * as dv_fam_2Ns from "./dv_fam_2_core.js";
export function callHub_dv_fam_2(n: number): number { return dvSym2Exec(n); }
export function callAlias_dv_fam_2(n: number): number { return dvAlt2Alias(n); }
export function callNs_dv_fam_2(n: number): number { return dv_fam_2Ns.dvSym2Exec(n); }
export function callDyn_dv_fam_2(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["dvSym2Exec"](1) + tbl[k](2); }
export function callAny_dv_fam_2(unk: any): number { return unk.dvSym2Exec(3); }
export function callAmbig_dv_fam_2(): number { return (globalThis as any).dvSym2Shared(4); }
