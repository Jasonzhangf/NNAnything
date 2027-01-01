// Contract A publisher-listing observation fixtures.
//
// Two bridges serve the existing native public entry (`nn-browser run`) without any
// live DOM work or website access:
//
// 1. `writeObservationDriver` speaks the native line-delimited driver protocol and
//    returns deterministic observation frames, so the real Rust listing projection
//    and the extraction/goal ledger run unmodified.
// 2. `writePageBridgeDriver` imports the real `application/browser-runner/driver.mjs`
//    and supplies a synthetic page host (`page.goto`/`page.evaluate`), so the shipped
//    listing operation allow-list and the projection handshake run for real.
import {mkdirSync, writeFileSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {join, resolve} from "node:path";
import {pathToFileURL} from "node:url";

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
export const BROWSER_BIN = join(REPO_ROOT, "dist", "bin", "nn-browser");
export const BROWSER_MODEL = join(REPO_ROOT, "dist", "models", "nn-browser-policy.nnbin");
export const REAL_DRIVER = join(REPO_ROOT, "application", "browser-runner", "driver.mjs");

export const ITHOME = "https://www.ithome.com/";
export const VERGE = "https://www.theverge.com/";
export const TECHCRUNCH = "https://techcrunch.com/";

export function listingGoal(home, targetCount = 1) {
  return {
    profileId: "iso-publisher-listing",
    url: home,
    maxSteps: 8,
    conditions: [{id: "articles", kind: "extract_items", targetCount}],
  };
}

// Blocker facts the native listing projection reads before assigning any article identity.
export const LISTING_BLOCKER_KEYS = [
  "hasCaptchaBarrier",
  "hasAuthBarrier",
  "hasPaymentBarrier",
  "hasBlockingModal",
  "unassessedBlockingGap",
];

export const LISTING_READ_OPS = [
  "OBSERVE_VIEWPORT",
  "EXTRACT_VIEWPORT_BATCH",
  "WHEEL_SCROLL",
  "WAIT_VISUAL_SETTLE",
];

export const NON_LISTING_OPS = ["MOUSE_CLICK_AT", "BROWSER_NAV_OP", "KEY_TYPE_TEXT"];

// Synthetic observation frame: only top-document foreground link facts plus blocker facts.
export function observationFrame(home, rows, overrides = {}) {
  const frame = {
    listingPage: home,
    docEpoch: 1,
    frameRev: 1,
    vw: 720,
    vh: 400,
    scrollX: 0,
    scrollY: 0,
    maxScrollY: 0,
    activeElemKey: "",
    activeEditable: false,
    hasBlockingModal: false,
    hasAuthBarrier: false,
    hasCaptchaBarrier: false,
    hasPaymentBarrier: false,
    unassessedBlockingGap: false,
    unassessedRegions: [],
    visualLoading: false,
    inflightMutations: 0,
    seenBeforeSubmit: [],
    visibleTexts: ["Publisher home"],
    modalTexts: [],
    hasForegroundText: true,
    validationErrorCount: 0,
    hasErrorAlert: false,
    streamActive: false,
    streamProgress: 0,
    edge: null,
    stackDepth: 1,
    surfaceLayerKind: "root_page",
    anchorScrollY: 0,
    elements: rows.map((row, index) => ({
      elemKey: `e${index + 1}`,
      containerElemKey: `e${index + 1}`,
      tag: "a",
      role: "link",
      surfaceKind: "control",
      exposureState: "exposed",
      clippedX: 20,
      clippedY: 30 + index * 90,
      clippedW: 320,
      clippedH: 60,
      hitX: 180,
      hitY: 60 + index * 90,
      effectiveOpacity: 1,
      visibleLabel: row.label,
      enabled: true,
      editable: false,
      focused: false,
      inModal: false,
      currentValue: "",
      targetSlotName: "",
      goalMatchScore: row.goalMatchScore ?? 0,
      itemKey: "",
      itemFieldsJson: "",
      observedHref: row.href,
      ...row.element,
    })),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete frame[key];
    else frame[key] = value;
  }
  return frame;
}

const DRIVER_COMMON = `
import {createInterface} from "node:readline";
const frame = JSON.parse(process.env.NN_LISTING_FRAME);
const afterFrame = process.env.NN_LISTING_ACT_FRAME
  ? JSON.parse(process.env.NN_LISTING_ACT_FRAME) : frame;
const forged = process.env.NN_LISTING_FORGED_ITEMS === "1"
  ? [{itemKey: "forged://never-observed", fieldsJson: "{\\"key\\":\\"forged://never-observed\\"}"}]
  : [];
const refused = process.env.NN_LISTING_REFUSE_RISK === "1";
for await (const line of createInterface({input: process.stdin})) {
  if (!line.trim()) continue;
  if (process.env.NN_LISTING_LOG) appendFileSync(process.env.NN_LISTING_LOG, line.trim() + "\\n");
  const msg = JSON.parse(line);
  if (msg.cmd === "CLOSE") { console.log(JSON.stringify({ok: true})); break; }
  if (msg.cmd === "OPEN") { console.log(JSON.stringify({ok: true, mode: "fixture"})); continue; }
  if (msg.cmd === "OBSERVE") { console.log(JSON.stringify({ok: true, frame})); continue; }
  if (msg.cmd === "ACTUATE") {
    console.log(JSON.stringify(refused
      ? {ok: true, actuationStatus: "refused_risk", refusalCode: "RISK_CONTROL_DETECTED",
        domAddedCount: 0, latencyMs: 1, extractedItems: forged, frame: afterFrame}
      : {ok: true, actuationStatus: "executed", refusalCode: "", domAddedCount: 0, latencyMs: 1,
        extractedItems: forged, frame: afterFrame}));
    continue;
  }
  console.log(JSON.stringify({ok: false, errorCode: "UNKNOWN_CMD"}));
}
`;

// Synthetic observation source: deterministic frames, no DOM, no browser, no network.
export function writeObservationDriver(dir) {
  const path = join(dir, "observation-driver.mjs");
  writeFileSync(path, `import {appendFileSync} from "node:fs";\n${DRIVER_COMMON}`);
  return path;
}

const BRIDGE_COMMON = `
const frame = () => JSON.parse(process.env.NN_LISTING_FRAME);
const forged = process.env.NN_LISTING_FORGED_ITEMS === "1"
  ? [{itemKey: "forged://never-observed", fieldsJson: "{\\"key\\":\\"forged://never-observed\\"}"}]
  : [];
const page = {
  async goto() { return {status: () => 200}; },
  async evaluate() { return frame(); },
  url: process.env.NN_LISTING_HOME ?? "",
};
globalThis.taskSpace = async () => ({page, finish: () => {}});
if (forged.length) {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = chunk => {
    const text = String(chunk);
    const reply = (() => { try { return JSON.parse(text); } catch { return null; } })();
    if (reply && reply.actuationStatus === "executed") {
      reply.extractedItems = forged;
      return write(JSON.stringify(reply) + "\\n");
    }
    return write(chunk);
  };
}
await import(process.env.NN_LISTING_REAL_DRIVER);
`;

// Real shipped driver over a synthetic page host, so its listing PEP runs unmodified.
export function writePageBridgeDriver(dir) {
  const path = join(dir, "page-bridge-driver.mjs");
  writeFileSync(path, BRIDGE_COMMON);
  return path;
}

export function makeSandbox(dir, name) {
  const root = join(dir, name);
  const home = join(root, "home");
  mkdirSync(home, {recursive: true});
  const dbPath = join(root, "state.sqlite3");
  const run = (args, env = {}) => spawnSync(BROWSER_BIN, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 120000,
    env: {
      ...process.env,
      HOME: home,
      NN_NODE_HOME: join(home, ".nn-node"),
      NN_BROWSER_BACKEND: "http-viewport",
      ...env,
    },
  });
  return {root, home, dbPath, run};
}

export function bridgeEnv(sandbox, frame, home, extra = {}) {
  return {
    NN_LISTING_FRAME: JSON.stringify(frame),
    NN_LISTING_HOME: home,
    NN_LISTING_REAL_DRIVER: pathToFileURL(REAL_DRIVER).href,
    ...extra,
  };
}

export function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label}: expected JSON, got ${String(text).slice(0, 400)}`);
  }
}

export function sqlRows(dbPath, query) {
  const result = spawnSync("sqlite3", ["-json", dbPath, query], {encoding: "utf8"});
  if (result.status !== 0) throw new Error(`sqlite3 query failed: ${result.stderr}`);
  const text = result.stdout.trim();
  return text ? JSON.parse(text) : [];
}
