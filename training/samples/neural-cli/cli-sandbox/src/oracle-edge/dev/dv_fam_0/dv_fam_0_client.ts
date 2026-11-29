import { dvSym0Exec, dvAlt0Alias } from "./dv_fam_0_hub.js";
import * as dv_fam_0Ns from "./dv_fam_0_core.js";
export function callHub_dv_fam_0(n: number): number { return dvSym0Exec(n); }
export function callAlias_dv_fam_0(n: number): number { return dvAlt0Alias(n); }
export function callNs_dv_fam_0(n: number): number { return dv_fam_0Ns.dvSym0Exec(n); }
export function callDyn_dv_fam_0(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["dvSym0Exec"](1) + tbl[k](2); }
export function callAny_dv_fam_0(unk: any): number { return unk.dvSym0Exec(3); }
export function callAmbig_dv_fam_0(): number { return (globalThis as any).dvSym0Shared(4); }
