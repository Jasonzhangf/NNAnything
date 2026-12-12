export function callerNoImp(a: number): number { return negTargetFn(a); }
export function callerPrivNoImp(a: number): number { return negPrivFn(a); }
export function callerShadow(items: Array<{ id: number }>): number[] {
  const negTargetFn = 42;
  return items.map((negTargetFn) => negTargetFn.id + negTargetFn);
}
export function callerDyn(obj: Record<string, any>, k: string): any {
  return obj[k](1) + obj.negTargetFn(2);
}
