import { verSym2Exec, verAlt2Alias } from "./ver_fam_2_hub.js";
import * as ver_fam_2Ns from "./ver_fam_2_core.js";
export function callHub_ver_fam_2(n: number): number { return verSym2Exec(n); }
export function callAlias_ver_fam_2(n: number): number { return verAlt2Alias(n); }
export function callNs_ver_fam_2(n: number): number { return ver_fam_2Ns.verSym2Exec(n); }
export function callDyn_ver_fam_2(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["verSym2Exec"](1) + tbl[k](2); }
export function callAny_ver_fam_2(unk: any): number { return unk.verSym2Exec(3); }
export function callAmbig_ver_fam_2(): number { return (globalThis as any).verSym2Shared(4); }
