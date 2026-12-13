import { scenes, expand } from "./scenes.mjs";
import {
  triggers,
  statusCases,
  waitCases,
  logicCases,
  recoveryCases,
  propertyCases,
  relationCases,
} from "./triggers.mjs";

export const suites = {
  "--triggers": { cases: triggers, variant: "ordinary" },
  "--status": { cases: statusCases, variant: "status" },
  "--recovery": { cases: recoveryCases, variant: "recovery" },
  "--properties": { cases: propertyCases, variant: "properties" },
  "--relations": { cases: relationCases, variant: "relations" },
  "--wait": { cases: waitCases, variant: "wait" },
  "--logic": { cases: logicCases, variant: "logic" },
};
const variants = {
  cli: ["symbols", "search", "absent"],
  browser: ["ordinary", "barrier"],
};
export function casesFor(domain, matrix, suite) {
  if (suite !== undefined) {
    if (domain !== "browser" || matrix || !Object.hasOwn(suites, suite))
      throw Error("invalid suite");
    return { cases: suites[suite].cases, variants: [suites[suite].variant] };
  }
  return {
    cases: scenes[domain].flatMap((f) => expand(domain, f, matrix)),
    variants: variants[domain],
  };
}
export const caseId = (domain, scene, variant) =>
  [domain, scene.source, scene.key, variant].filter(Boolean).join("/");
