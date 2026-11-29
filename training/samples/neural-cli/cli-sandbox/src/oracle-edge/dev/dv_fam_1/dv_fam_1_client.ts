import { dvSym1Exec, dvAlt1Alias } from "./dv_fam_1_hub.js";
import * as dv_fam_1Ns from "./dv_fam_1_core.js";
export function callHub_dv_fam_1(n: number): number { return dvSym1Exec(n); }
export function callAlias_dv_fam_1(n: number): number { return dvAlt1Alias(n); }
export function callNs_dv_fam_1(n: number): number { return dv_fam_1Ns.dvSym1Exec(n); }
export function callDyn_dv_fam_1(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["dvSym1Exec"](1) + tbl[k](2); }
export function callAny_dv_fam_1(unk: any): number { return unk.dvSym1Exec(3); }
export function callAmbig_dv_fam_1(): number { return (globalThis as any).dvSym1Shared(4); }
