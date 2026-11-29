import { dvSym3Exec, dvAlt3Alias } from "./dv_fam_3_hub.js";
import * as dv_fam_3Ns from "./dv_fam_3_core.js";
export function callHub_dv_fam_3(n: number): number { return dvSym3Exec(n); }
export function callAlias_dv_fam_3(n: number): number { return dvAlt3Alias(n); }
export function callNs_dv_fam_3(n: number): number { return dv_fam_3Ns.dvSym3Exec(n); }
export function callDyn_dv_fam_3(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["dvSym3Exec"](1) + tbl[k](2); }
export function callAny_dv_fam_3(unk: any): number { return unk.dvSym3Exec(3); }
export function callAmbig_dv_fam_3(): number { return (globalThis as any).dvSym3Shared(4); }
