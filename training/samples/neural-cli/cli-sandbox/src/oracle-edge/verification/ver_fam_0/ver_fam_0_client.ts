import { verSym0Exec, verAlt0Alias } from "./ver_fam_0_hub.js";
import * as ver_fam_0Ns from "./ver_fam_0_core.js";
export function callHub_ver_fam_0(n: number): number { return verSym0Exec(n); }
export function callAlias_ver_fam_0(n: number): number { return verAlt0Alias(n); }
export function callNs_ver_fam_0(n: number): number { return ver_fam_0Ns.verSym0Exec(n); }
export function callDyn_ver_fam_0(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["verSym0Exec"](1) + tbl[k](2); }
export function callAny_ver_fam_0(unk: any): number { return unk.verSym0Exec(3); }
export function callAmbig_ver_fam_0(): number { return (globalThis as any).verSym0Shared(4); }
