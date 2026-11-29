import { verSym1Exec, verAlt1Alias } from "./ver_fam_1_hub.js";
import * as ver_fam_1Ns from "./ver_fam_1_core.js";
export function callHub_ver_fam_1(n: number): number { return verSym1Exec(n); }
export function callAlias_ver_fam_1(n: number): number { return verAlt1Alias(n); }
export function callNs_ver_fam_1(n: number): number { return ver_fam_1Ns.verSym1Exec(n); }
export function callDyn_ver_fam_1(tbl: Record<string, (x: number) => number>, k: string): number { return tbl["verSym1Exec"](1) + tbl[k](2); }
export function callAny_ver_fam_1(unk: any): number { return unk.verSym1Exec(3); }
export function callAmbig_ver_fam_1(): number { return (globalThis as any).verSym1Shared(4); }
