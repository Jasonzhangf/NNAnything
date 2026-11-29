import { verSym3Exec, verAlt3Alias } from "./ver_fam_3_hub.js";
import * as ver_fam_3Ns from "./ver_fam_3_core.js";
export function callHub_ver_fam_3(n: number): number { return verSym3Exec(n); }
export function callAlias_ver_fam_3(n: number): number { return verAlt3Alias(n); }
export function callNs_ver_fam_3(n: number): number { return ver_fam_3Ns.verSym3Exec(n); }
export function callDyn_ver_fam_3(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["verSym3Exec"](1) + tbl[k](2); }
export function callAny_ver_fam_3(unk: any): number { return unk.verSym3Exec(3); }
export function callAmbig_ver_fam_3(): number { return (globalThis as any).verSym3Shared(4); }
