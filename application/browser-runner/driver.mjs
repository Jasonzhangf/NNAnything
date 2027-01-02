#!/usr/bin/env node
// Thin Layer-1 Pure-Viewport Perception & Layer-2 Humanized Actuation Driver for nn-browser.
// Strictly observes only [0, vw] x [0, vh], stores live element handles via WeakRef in memory
// (zero DOM attribute injection), verifies live target connectedness + geometry right before
// actuation, and executes 100% humanized pointer/keyboard/wheel operations.

import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, createConnection } from "node:net";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { appendFile, mkdir, readFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  computeCognitiveDwellMs,
  planDigraphKeystrokes,
  planFittsTrajectory,
  planInertialWheelPulses,
  resolveTimeScale,
  sampleOffCenterHitPoint,
} from "./kinematics.mjs";

function isLocalOrMockRuntime(rawUrl) {
  if (process.env.FIXTURE || process.env.NN_FIXTURE_URL) return true;
  try {
    const u = new URL(String(rawUrl || ""));
    if (u.protocol === "file:") return true;
    const h = u.hostname.toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
  } catch {
    return true;
  }
}

const revealWord = /\b(search|filter|menu|toggle)\b/i;
const riskText = /(log ?in|sign ?in|sign ?up|register|登录|注册|checkout|purchase|buy|pay|下单|支付|购买|delete|remove|删除)/i;
const riskPath = /login|signin|checkout|payment/i;

// Recheck the observations that Rust saw, without re-deciding eligibility.
function sameRevealTarget(previous, elements, key) {
  const before = previous?.find(e => e.elemKey === key);
  const now = elements.find(e => e.elemKey === key);
  return before && now && now.enabled && now.exposureState === "exposed" &&
    ["tag", "role", "surfaceKind", "editable", "ariaExpanded", "ariaControls", "visibleLabel",
     "revealWord", "riskText", "sameOrigin", "riskPath", "allowRevealNav"].every(k => before[k] === now[k]);
}

// Standalone foreground prompts only. Never inspect the challenge image.
const riskPrompt = /^(?:请(?:先)?(?:拖动滑块完成拼图|完成安全验证|进行身份验证)|访问异常|账号异常|网络环境存在风险|(?:请求|操作|访问)(?:过于频繁|频繁|频次过高|次数过多)|正在(?:进行安全验证|检查您的浏览器|验证您是否是真人)|checking your browser|verifying you are human|安全验证|验证码|captcha|verify (?:you are )?human|too many requests)(?:[，,。！!：:.…\s]|$)/i;

const FORBIDDEN_PROFILES = new Set([
  "default",
  "profile 1",
  "profile_1",
  "personal",
  "system",
  "user",
]);

function validateIsolatedProfile(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return {
      ok: false,
      errorCode: "MISSING_ISOLATED_PROFILE",
      message: "BrowserGoalSpec requires an explicit isolated profileId.",
    };
  }
  if (FORBIDDEN_PROFILES.has(trimmed.toLowerCase())) {
    return {
      ok: false,
      errorCode: "FORBIDDEN_DEFAULT_PROFILE",
      message: `profileId '${trimmed}' is forbidden; Default/personal profiles are never touched.`,
    };
  }
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    return {
      ok: false,
      errorCode: "INVALID_PROFILE_IDENTIFIER",
      message: `profileId '${trimmed}' contains invalid characters.`,
    };
  }
  return { ok: true, profileId: trimmed };
}

const SECRET_SLOT_NAMES = new Set([
  "password",
  "passwd",
  "pwd",
  "secret",
  "passcode",
  "api_key",
  "apikey",
  "access_token",
  "otp",
  "otp_code",
]);

function isSecretSlotName(slot) {
  return SECRET_SLOT_NAMES.has(String(slot || "").trim().toLowerCase());
}

function isVaultHandle(val) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s.startsWith("vault://")) return false;
  const rest = s.slice("vault://".length);
  return rest.length > 0 && !/\s/.test(rest) && [...rest].every((c) => c >= "!" && c <= "~");
}

let injectedVaultJson = null;
let injectedVaultFile = null;

async function loadVaultMap() {
  let rawObj = null;
  const envJson = process.env.NN_BROWSER_VAULT_JSON ?? injectedVaultJson;
  if (envJson) {
    rawObj = JSON.parse(envJson);
  } else {
    const vaultPath =
      process.env.NN_BROWSER_VAULT_FILE ||
      injectedVaultFile ||
      join(process.env.NN_NODE_HOME || join(homedir(), ".nn-node"), "vault.json");
    try {
      rawObj = JSON.parse(await readFile(vaultPath, "utf8"));
    } catch {
      rawObj = null;
    }
  }
  return rawObj && typeof rawObj === "object" ? rawObj : {};
}

function lookupVaultPath(vaultObj, handle) {
  if (!isVaultHandle(handle) || !vaultObj || typeof vaultObj !== "object") return undefined;
  const trimmed = handle.trim();
  const path = trimmed.slice("vault://".length);
  if (Object.hasOwn(vaultObj, trimmed) && typeof vaultObj[trimmed] === "string") {
    return vaultObj[trimmed];
  }
  if (Object.hasOwn(vaultObj, path) && typeof vaultObj[path] === "string") {
    return vaultObj[path];
  }
  let cur = vaultObj;
  for (const seg of path.split("/").filter(Boolean)) {
    if (!cur || typeof cur !== "object" || !Object.hasOwn(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return typeof cur === "string" ? cur : undefined;
}

async function buildGoalVaultContext(goal) {
  const vaultObj = await loadVaultMap();
  const secretByHandle = new Map();
  const handleBySlot = new Map();
  for (const cond of Array.isArray(goal?.conditions) ? goal.conditions : []) {
    if (cond?.kind === "fill_slot" && isVaultHandle(cond.expectedValue)) {
      const h = cond.expectedValue.trim();
      if (cond.slotName) handleBySlot.set(String(cond.slotName), h);
      const sec = lookupVaultPath(vaultObj, h);
      if (typeof sec === "string" && sec.length > 0) {
        secretByHandle.set(h, sec);
      }
    }
  }
  const resolveHandle = async (handle) => {
    const h = String(handle || "").trim();
    if (secretByHandle.has(h)) return secretByHandle.get(h);
    const freshVault = await loadVaultMap();
    const sec = lookupVaultPath(freshVault, h);
    if (typeof sec === "string" && sec.length > 0) {
      secretByHandle.set(h, sec);
      return sec;
    }
    return undefined;
  };
  const sanitizeObservedValue = (rawValue, inputType, targetSlotName) => {
    const val = String(rawValue ?? "");
    const slotHandle = targetSlotName ? handleBySlot.get(targetSlotName) : undefined;
    let matchedHandle;
    if (val.length > 0) {
      if (slotHandle && secretByHandle.get(slotHandle) === val) {
        matchedHandle = slotHandle;
      } else {
        for (const [h, sec] of secretByHandle.entries()) {
          if (sec === val) {
            matchedHandle = h;
            break;
          }
        }
      }
    }
    const mustRedact =
      String(inputType || "").toLowerCase() === "password" ||
      isSecretSlotName(targetSlotName) ||
      Boolean(slotHandle) ||
      Boolean(matchedHandle);
    if (!mustRedact) return val;
    if (val.length === 0) return "";
    return matchedHandle || "<redacted:non_empty>";
  };
  const containsAnySecret = (text) => {
    const s = String(text || "");
    if (!s) return false;
    for (const sec of secretByHandle.values()) {
      if (sec && s.includes(sec)) return true;
    }
    return false;
  };
  return { resolveHandle, sanitizeObservedValue, containsAnySecret, handleBySlot };
}

// Physical cadence in ms. State transitions require a new observation.
const TIMING=Object.freeze({
  MOUSE_CLICK_AT:{move:10,hold:22,after:35},
  MOUSE_HOVER_AT:{move:10,after:35},
  KEY_TYPE_TEXT:{character:16,after:25},
  KEY_PRESS_COMBO:{after:30},
  WHEEL_SCROLL:{pulse:16,after:30},
  WAIT_VISUAL_SETTLE:{limit:360,check:45},
  SEARCH:{web:8000,media:4000,check:50},
});

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeClippedRect(rect, vw, vh) {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(vw, rect.x + rect.w);
  const bottom = Math.min(vh, rect.y + rect.h);
  const w = right - left;
  const h = bottom - top;
  if (w < 4 || h < 4) return null;
  return { x: left, y: top, w, h };
}

function fiveSamplePoints(clipped) {
  const insetX = Math.min(6, Math.max(1.5, clipped.w * 0.2));
  const insetY = Math.min(6, Math.max(1.5, clipped.h * 0.2));
  return [
    { x: clipped.x + clipped.w * 0.5, y: clipped.y + clipped.h * 0.5 },
    { x: clipped.x + insetX, y: clipped.y + insetY },
    { x: clipped.x + clipped.w - insetX, y: clipped.y + insetY },
    { x: clipped.x + insetX, y: clipped.y + clipped.h - insetY },
    { x: clipped.x + clipped.w - insetX, y: clipped.y + clipped.h - insetY },
  ];
}

function scoreGoalMatch(node, goal) {
  const conditions = Array.isArray(goal?.conditions) ? goal.conditions : [];
  const label = (node.visibleLabel || "").toLowerCase();
  let best = 0;
  for (const cond of conditions) {
    if (cond.kind === "fill_slot" && node.editable) {
      if (cond.slotName && node.targetSlotName === cond.slotName) {
        best = Math.max(best, 0.96);
      } else if (cond.slotName && label.includes(String(cond.slotName).toLowerCase())) {
        best = Math.max(best, 0.88);
      }
    } else if (cond.kind === "click_target" && !node.editable) {
      const exp = String(cond.expectedValue || "").toLowerCase().trim();
      if (exp && label === exp) {
        best = Math.max(best, 0.96);
      } else if (exp && label.includes(exp)) {
        best = Math.max(best, 0.86);
      }
    }
  }
  return best;
}

function classifyContainerMatch(containerText, goal) {
  const filter = goal?.containerFilter;
  if (!filter) return "none";
  const mustInclude = Array.isArray(filter.mustInclude) ? filter.mustInclude : [];
  const mustExclude = Array.isArray(filter.mustExclude) ? filter.mustExclude : [];
  if (mustInclude.length === 0 && mustExclude.length === 0) return "none";
  const text = String(containerText || "").toLowerCase();
  if (!text.trim()) return "unresolved";
  for (const ex of mustExclude) {
    if (ex && text.includes(String(ex).toLowerCase())) {
      return "excluded";
    }
  }
  if (mustInclude.length > 0) {
    const allInc = mustInclude.every((inc) => text.includes(String(inc).toLowerCase()));
    return allInc ? "confirmed" : "unresolved";
  }
  return "confirmed";
}

// ============================================================================
// Mode A: one viewport loop shared by page hosts with a Playwright Page API.
// ============================================================================
async function isolatedChrome(options = {}) {
  const { chromium } = createRequire(import.meta.url)(process.env.NN_BROWSER_PLAYWRIGHT);
  const headless = options?.headless !== false;
  if (options?.profileTier === "Tier1_ScopedAccount" && options?.profile) {
    const nnHome = process.env.NN_NODE_HOME || join(homedir(), ".nn-node");
    const profileDir = join(nnHome, "profiles", String(options.profile));
    await mkdir(profileDir, { recursive: true });
    const context = await chromium.launchPersistentContext(profileDir, {
      channel: "chrome",
      headless,
      acceptDownloads: false,
      serviceWorkers: "block",
    });
    try {
      const page = context.pages()[0] || (await context.newPage());
      return { page, context, finish: () => context.close() };
    } catch (error) {
      await context.close();
      throw error;
    }
  }
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
    const page = await context.newPage();
    return { page, context, finish: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

function isLoopbackHost(hostname) {
  const h = (hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "::1" || h === "localhost" || h.endsWith(".localhost") || /^127\./.test(h);
}

function isPrivateOrUnsafeHost(hostname) {
  const h = (hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || isLoopbackHost(h) || h === "0.0.0.0" || h === "::") return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)) return true;
  const m172 = /^172\.(\d+)\./.exec(h);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^(fe80:|fc|fd|::ffff:127\.|::ffff:10\.|::ffff:192\.168\.|::ffff:169\.254\.)/.test(h)) return true;
  return false;
}

async function openPageBackend(spaceFn, profileId, url, goal, statusTo, sessionOpts = {}) {
  const {listing, readRegion} = sessionOpts;
  const profileTier = sessionOpts.profileTier || "Tier0_Ephemeral";
  const initialScrollY = Math.max(0, Number(sessionOpts.initialScrollY || 0));
  const vaultCtx = await buildGoalVaultContext(goal);
  const space = await spaceFn({
    profile: profileId,
    profileTier,
    url, goal,
    headless: process.env.NN_BROWSER_HEADLESS !== "0",
  });
  if (!space.media && goal?.allowLoopbackFixture === true && isWebSearch(goal) && goal?.fixtureEngine && isLoopbackHost(new URL(url).hostname)) {
    space.media = searchRoutes.find(([, r]) => r.engine === goal.fixtureEngine)?.[1];
  }
  let page = space.page || (typeof space.newPage === "function" ? await space.newPage() : null);
  if (!page) {
    await (space.finish?.({ keep: [] }) || space.close?.());
    throw new Error("ego-browser taskSpace did not expose a page handle");
  }
  let ssrfBlocked = false;
  if (goal?.goalKind === "page_read" && goal?.ssrfGuard === true && typeof page.route === "function") {
    await page.route("**/*", async route => {
      try {
        const reqUrl = new URL(route.request().url());
        const unsafeScheme = !["http:", "https:"].includes(reqUrl.protocol) || reqUrl.username || reqUrl.password;
        const unsafeHost = isPrivateOrUnsafeHost(reqUrl.hostname)
          && !(goal?.allowLoopbackFixture === true && isLoopbackHost(reqUrl.hostname));
        if (unsafeScheme || unsafeHost) {
          ssrfBlocked = true;
          return route.abort("blockedbyclient");
        }
      } catch {
        ssrfBlocked = true;
        return route.abort("blockedbyclient");
      }
      return route.continue();
    });
  }
  try {
    const response = await page.goto(url, { waitUntil: "domcontentloaded", ...(space.media?.engine ? {timeout:30000} : {}) });
    if (ssrfBlocked) {
      throw new Error("REDIRECT_SSRF_BLOCKED");
    }
    if (goal?.goalKind === "page_read") {
      const httpStatus = typeof response?.status === "function"
        ? response.status()
        : (typeof response?.status === "number" ? response.status : null);
      if (httpStatus !== null && httpStatus >= 400) {
        throw new Error(`HTTP_STATUS_${httpStatus}`);
      }
      let finalUrl;
      try {
        const rawFinalUrl = typeof page.url === "function" ? await page.url() : page.url;
        finalUrl = new URL(rawFinalUrl);
      } catch {
        throw new Error("REDIRECT_SSRF_BLOCKED");
      }
      if (!["http:", "https:"].includes(finalUrl.protocol) || finalUrl.username || finalUrl.password) {
        throw new Error("REDIRECT_SSRF_BLOCKED");
      }
      if (goal?.ssrfGuard === true && isPrivateOrUnsafeHost(finalUrl.hostname)
          && !(goal?.allowLoopbackFixture === true && isLoopbackHost(finalUrl.hostname))) {
        throw new Error("REDIRECT_SSRF_BLOCKED");
      }
    }
  } catch (error) {
    await (space.finish?.({ keep: [] }) || space.close?.());
    if (ssrfBlocked) throw new Error("REDIRECT_SSRF_BLOCKED");
    throw error;
  }
  if (initialScrollY > 0) {
    await page.evaluate((sy) => window.scrollTo(0, sy), initialScrollY).catch(() => {});
  }
  let cursorPos = { x: 64, y: 64 };
  let lastEdge;
  const trigger=statusTo?.baseline ? statusTo : null;
  let started, revision, proofOwner;
  let pageNumber=1, nextDocEpoch=1, expectedUrl=url, nextWitness;
  const windowStack = [{
    page,
    docEpoch: 1,
    layerKind: "root_page",
    anchorScrollY: 0,
    savedScrollX: 0,
    savedScrollY: initialScrollY,
  }];
  let modalAnchorScrollY = null;
  let lastRootScrollY = initialScrollY;
  const pendingChildPages = [];
  const sameTabAnchorStack = [];
  let beforeClickHref = "";
  let childDepthBeforeClick = 1;
  const browserCtx = typeof page.context === "function" ? page.context() : space.context;
  if (browserCtx && typeof browserCtx.on === "function") {
    browserCtx.on("page", (childPage) => {
      if (childPage !== windowStack[0].page) pendingChildPages.push(childPage);
    });
  }
  const syncActiveWindow = async () => {
    while (windowStack.length > 1 && windowStack[windowStack.length - 1].page.isClosed()) {
      windowStack.pop();
      const top = windowStack[windowStack.length - 1];
      page = top.page;
      pageNumber = top.docEpoch;
      await page
        .evaluate(({ sx, sy }) => window.scrollTo(sx, sy), {
          sx: top.savedScrollX || 0,
          sy: top.savedScrollY || 0,
        })
        .catch(() => {});
    }
  };
  const more=goal?.loadMore===true && space.media?.more;
  const extracted=new Set();
  let remainingChars=goal.maxChars ?? 12000;
  let loadedThrough=0, batch=1;
  let submitted = false;
  const priorLinks = new Set();
  const search = goal.searchResults;
  const query = search && goal.conditions.find(c=>c.kind==="fill_slot" && c.slotName===search.slotName).expectedValue;
  const submit = search && goal.conditions.find(c=>c.id===search.submitId);

  let lastElements;
  const captureFrame = async (watchMs = 0) => {
    await syncActiveWindow();
    if (watchMs) {
      // Wake on a page change or the next bounded stability check. No input events.
      await page.evaluate(({ms,revision})=>new Promise(resolve=>{
        if(revision!==undefined && window.__nnViewportState?.revision!==revision) return resolve();
        const done=()=>{ observer.disconnect(); clearTimeout(timer); resolve(); };
        const observer=new MutationObserver(done);
        const timer=setTimeout(done,ms);
        observer.observe(document,{subtree:true,childList:true,attributes:true,characterData:true});
      }),{ms:watchMs,revision});
    }
    const snapshot = await page.evaluate(async ({goalSpec, wordSource, textSource, pathSource, riskSource, statusTo, startUrl, submitted, query, prior,media,pageNumber,batch,measureLinks,readRegion,stackDepthArg}) => {
      const revealWord = new RegExp(wordSource, "i");
      const riskText = new RegExp(textSource, "i");
      const riskPath = new RegExp(pathSource, "i");
      let challenge=false;
      const checkLocation=()=>{
        if (!media) return;
        const start=new URL(startUrl);
        if(location.href===start.href) return;
        if(media.challenge && location.origin===start.origin && location.pathname.startsWith(media.challenge)){
          challenge=true;
          return;
        }
        if(media.trailingSlash && location.pathname===start.pathname+"/") start.pathname+="/";
        if(media.renderParam && location.search!==start.search)
          start.search+="&"+new URLSearchParams([media.renderParam]);
        if(location.href!==start.href) throw new Error("MEDIA_SEARCH_LOCATION_CHANGED");
      };
      if(!media?.engine) checkLocation();
      const oldLinks = new Set(prior);
      const seenBeforeSubmit = [];
      const prompt = new RegExp(riskSource, "i");
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const scrollX = window.scrollX || 0;
      let scrollY = window.scrollY || 0;
      const docEl = document.documentElement;
      const docScrollHeight = Math.max(
        docEl ? docEl.scrollHeight : vh,
        document.body ? document.body.scrollHeight : vh,
        vh,
      );
      let maxScrollY = Math.max(0, docScrollHeight - vh);
      const docOverflowHidden = Boolean(
        docEl && getComputedStyle(docEl).overflowY === "hidden" &&
        (!document.body || getComputedStyle(document.body).overflowY === "hidden"),
      );
      if (maxScrollY <= 4 || docOverflowHidden) {
        let bestPane = null;
        let bestArea = 0;
        for (const cand of document.querySelectorAll("#page-wrapper, main, [role='main'], article, div, section")) {
          if (cand.scrollHeight <= cand.clientHeight + 8) continue;
          const cs = getComputedStyle(cand);
          if (cs.overflowY !== "auto" && cs.overflowY !== "scroll") continue;
          const rect = cand.getBoundingClientRect();
          const cw = Math.min(vw, rect.right) - Math.max(0, rect.left);
          const ch = Math.min(vh, rect.bottom) - Math.max(0, rect.top);
          if (cw < vw * 0.4 || ch < vh * 0.4) continue;
          const area = cw * ch;
          if (area > bestArea) {
            bestArea = area;
            bestPane = cand;
          }
        }
        if (bestPane) {
          scrollY = bestPane.scrollTop || 0;
          maxScrollY = Math.max(0, bestPane.scrollHeight - bestPane.clientHeight);
        }
      }

      if (!window.__nnViewportState) {
        window.__nnViewportState = {
          docEpoch: pageNumber,
          frameRev: 0,
          nextId: 1,
          nodeToKey: new WeakMap(),
          keyToWeak: new Map(),
          inflightMutations: 0,
          revision: 0,
        };
        document.addEventListener("visibilitychange",()=>{ window.__nnViewportState.revision++; });
        const mo = new MutationObserver((list) => {
          window.__nnViewportState.revision++;
          // Animated decorations must not keep a read-only results list busy.
          // Recheck the actual foreground, including barriers, on every frame.
          if(media?.engine && !list.some(change=>{
            const owner=change.target.nodeType===1 ? change.target : change.target.parentElement;
            return owner?.closest(media.link) || [...change.addedNodes,...change.removedNodes]
              .some(node=>node.nodeType===1 && (node.matches("a[href]") || node.querySelector("a[href]")));
          })) return;
          window.__nnViewportState.inflightMutations += list.length;
          clearTimeout(window.__nnViewportState.moTimer);
          window.__nnViewportState.moTimer = setTimeout(() => {
            window.__nnViewportState.inflightMutations = 0;
          }, 80);
        });
        mo.observe(document.documentElement || document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      }
      const st = window.__nnViewportState;
      st.docEpoch = pageNumber;
      const observedRevision=st.revision;
      st.frameRev += 1;

      const keyFor = (el) => {
        let k = st.nodeToKey.get(el);
        if (!k) {
          k = `el-${st.nextId++}`;
          st.nodeToKey.set(el, k);
          st.keyToWeak.set(k, new WeakRef(el));
        }
        return k;
      };

      const effOpacity = (el) => {
        let cur = el;
        let op = 1;
        while (cur && cur.nodeType === 1) {
          const cs = window.getComputedStyle(cur);
          if (cs.display === "none" || cs.visibility === "hidden") return 0;
          const v = parseFloat(cs.opacity || "1");
          if (!Number.isNaN(v)) op *= v;
          if (op <= 0.05) return op;
          cur = cur.parentElement;
        }
        return op;
      };

      const unassessedRegions = [];
      let unassessedBlockingGap = false;
      for (const frameEl of Array.from(document.querySelectorAll("iframe, canvas"))) {
        const r = frameEl.getBoundingClientRect();
        const left = Math.max(0, r.left);
        const top = Math.max(0, r.top);
        const right = Math.min(vw, r.right);
        const bottom = Math.min(vh, r.bottom);
        if (right - left >= 4 && bottom - top >= 4 && effOpacity(frameEl) > 0.05) {
          const tag = frameEl.tagName.toLowerCase();
          let crossOrigin = tag === "canvas";
          if (tag === "iframe") {
            try {
              crossOrigin = !frameEl.contentDocument;
            } catch {
              crossOrigin = true;
            }
          }
          if (crossOrigin) {
            unassessedRegions.push({ kind: tag, reason: "opaque_embedded_surface" });
            if ((right - left) * (bottom - top) > vw * vh * 0.45) {
              unassessedBlockingGap = true;
            }
          }
        }
      }

      const isCruiseGoal = goalSpec?.goalKind === "feed_cruise";
      const modalRoot = Array.from(
        document.querySelectorAll("[role='dialog'], [aria-modal='true'], dialog[open], [data-modal='true']"),
      ).find((m) => {
        const r = m.getBoundingClientRect();
        if (r.width < 20 || r.height < 20 || effOpacity(m) <= 0.05) return false;
        if (!isCruiseGoal) return true;
        // Exclude ephemeral filter/menu/listbox popovers from blocking feed_cruise or masquerading as card drawers.
        const isExplicitModal =
          m.matches("[aria-modal='true'], dialog[open], [data-modal='true']");
        if (isExplicitModal) return true;
        const areaRatio = (r.width * r.height) / Math.max(1, window.innerWidth * window.innerHeight);
        const isPopoverRole = Boolean(
          m.querySelector("[role='menu'], [role='listbox'], [role='option'], [role='menuitem']"),
        );
        return areaRatio >= 0.15 && !isPopoverRole;
      }) || null;

      const hasBlockingModal = Boolean(modalRoot);
      const activeEl = document.activeElement;
      let activeElemKey = "";
      let activeEditable = false;

      const observeProperties = statusTo?.relation || statusTo?.names?.some(n=>typeof n==="object");
      const reading = goalSpec.goalKind === "page_read";
      const BLOCK_ROLE_SPECS = {h1:"heading",h2:"heading",h3:"heading",h4:"heading",h5:"heading",h6:"heading",
        p:"paragraph",blockquote:"paragraph",pre:"code",table:"table",li:"list_item"};
      const blockSelector = Object.keys(BLOCK_ROLE_SPECS).join(",");
      const exclude = 'nav,header,footer,aside,[role="navigation"],[role="banner"],[role="contentinfo"],[role="complementary"],[hidden],[aria-hidden="true"],[data-ad],[role="dialog"],[aria-modal="true"],.ad,.advertisement,[aria-label="advertisement" i]';
      // Semantic scope is observed, never inferred from body prose. A declared publisher
      // region applies only when no native semantic element exists, and only on a unique match.
      const semanticRoot = reading
        ? ["article", "main", '[role="main"]'].flatMap(sel => [...document.querySelectorAll(sel)])
          .find(el => !el.closest(exclude)) ?? null
        : null;
      const declaredRoot = reading && readRegion && !semanticRoot
        ? [...document.querySelectorAll(readRegion.region)].filter(el => !el.closest(exclude)) : [];
      const scopeRoot = semanticRoot ?? (declaredRoot.length === 1 ? declaredRoot[0] : null);
      const bodyRoot = reading ? (scopeRoot ?? document.body) : null;
      const scopeLabel = semanticRoot?.localName === "article" ? "article"
        : semanticRoot?.localName === "main" ? "main"
        : semanticRoot ? '[role="main"]' : scopeRoot ? "declared_region" : "body";
      const publishedStamp = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})|\d{4}[年/-]\d{1,2}[月/-]\d{1,2}[日 ]*\s*\d{1,2}:\d{2}(?::\d{2})?/;
      const regionText = root => {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const parts = [];
        for (let t; (t = walker.nextNode());) {
          const host = t.parentElement;
          if (!host || host.closest(exclude) || host.closest("script,style,noscript")) continue;
          if (!host.getClientRects().length || effOpacity(host) <= 0.05) continue;
          parts.push(t.data);
        }
        return parts.join(" ");
      };
      const publishedEvidence = root => {
        const metaValue = [...document.querySelectorAll('meta[property="article:published_time" i],meta[name="article:published_time" i]')]
          .map(el => el.getAttribute("content")).find(value => value?.trim());
        const timeEl = root && [...root.querySelectorAll('time[datetime][itemprop~="datePublished"], [itemprop~="datePublished"] time[datetime]')].find(el =>
          el.getAttribute("datetime")?.trim() && !el.closest(exclude) &&
          el.getClientRects().length > 0 && effOpacity(el) > 0.05);
        const timeValue = timeEl?.getAttribute("datetime");
        const visibleValue = root && publishedStamp.exec(regionText(root))?.[0];
        const publicationLabel = /^(?:(?:originally published|published)(?: on| at)?|publication (?:date|time)|发布时间|发表时间|發佈時間|發布時間)(?:\s*[:：]\s*|\s+)/i;
        const originalVisible = root && [...root.querySelectorAll('[itemprop~="datePublished"],time,p,span')]
          .filter(el => !el.closest(exclude) && el.getClientRects().length && effOpacity(el) > 0.05)
          .map(el => regionText(el).trim())
          .filter(text => publicationLabel.test(text))
          .map(text => text.replace(publicationLabel, ""))
          .map(text => publishedStamp.exec(text))
          .find(match => match?.index === 0)?.[0];
        // Declared publisher timestamp field: raw observed text, no label parsing, no timezone.
        const declaredField = root && readRegion?.timestamp
          ? [...root.querySelectorAll(readRegion.timestamp)]
            .filter(el => !el.closest(exclude) && el.getClientRects().length && effOpacity(el) > 0.05)
          : [];
        const declaredStamp = declaredField.length === 1
          ? publishedStamp.exec(regionText(declaredField[0]))?.[0] : undefined;
        const candidates = [
          [metaValue, "meta:article:published_time"],
          [timeValue, "time[datetime]"],
          [declaredStamp, "declared_region:publication_field"],
          [originalVisible, "visible_text"],
        ];
        const observed = candidates.find(([value]) => value);
        return {
          ...(observed ? {publishedAt:observed[0], publishedSource:observed[1]} : {}),
          ...(metaValue ? {publishedMeta:metaValue, publishedMetaSource:"meta:article:published_time"} : {}),
          ...(declaredStamp ? {publishedDeclared:declaredStamp,
            publishedDeclaredSource:"declared_region:publication_field"} : {}),
          ...(visibleValue ? {publishedVisible:visibleValue, publishedVisibleSource:"semantic_region:visible_text"} : {}),
          publicationEvidence: {metadata:metaValue ? "observed" : "absent",
            declaredField:declaredStamp ? "observed" : "absent",
            visibleTimestamp:visibleValue ? "observed" : "absent",
            originalVisibleTimestamp:originalVisible ? "observed" : "absent"},
        };
      };
      const published = reading ? publishedEvidence(scopeRoot) : null;
      const occurrences = new Map();
      const blockFor = el => {
        const blockKind = BLOCK_ROLE_SPECS[el.localName];
        if (!blockKind || !bodyRoot.contains(el) || el.closest(exclude) || el.parentElement?.closest("pre,table,blockquote") ||
            (el.localName==="li" && el.querySelector(blockSelector))) return;
        const raw = el.innerText;
        const norm = raw.trim().replace(/\s+/g," ");
        if (norm.length<2) return;
        const identity = blockKind+"|"+norm;
        const index = occurrences.get(identity) ?? 0;
        occurrences.set(identity,index+1);
        let hash=2166136261;
        for(const ch of identity+"|"+index) hash=Math.imul(hash ^ ch.codePointAt(0),16777619);
        const text = ["code","table"].includes(blockKind) ? raw : norm;
        return {key:"block:"+(hash>>>0).toString(16),blockKind,text,
          ...(blockKind==="heading" ? {level:Number(el.localName[1])} : {}),
          ...(bodyRoot===document.body ? {contentFallback:"body"} : {}),
          ...(reading ? {contentRoot:scopeLabel,
            landedUrl:location.href, ...published} : {})};
      };
      const allNodes = Array.from(
        document.querySelectorAll(
          "button, a[href], input, textarea, select, [role='button'], [role='link'], [role='textbox'], [role='menuitem'], [role='checkbox'], [role='radio'], [role='switch'], [data-surface-kind], [data-item-key], [data-scrollable-axes], article, h1, h2, h3, [role='status']" +
          (reading ? ", "+blockSelector : "") +
          (goalSpec?.goalKind === "feed_cruise" ? ", [data-card], [data-comment], [data-slide], [role='article'], [role='comment'], figure, li[id], li.story, tr.athing, tr.comtr, .comment, .commtext" : "") +
          (observeProperties ? ", [aria-label]" : ""),
        ),
      );
      if (!media && !reading) {
        const seenNodes = new Set(allNodes);
        let addedScrollers = 0;
        for (const sc of document.querySelectorAll("div, section, ul, main")) {
          if (seenNodes.has(sc)) continue;
          if (sc.scrollHeight <= sc.clientHeight + 8 && sc.scrollWidth <= sc.clientWidth + 8) continue;
          const cs = getComputedStyle(sc);
          const ox = (cs.overflowX === "auto" || cs.overflowX === "scroll") && sc.scrollWidth > sc.clientWidth + 8;
          const oy = (cs.overflowY === "auto" || cs.overflowY === "scroll") && sc.scrollHeight > sc.clientHeight + 8;
          if (ox || oy) {
            allNodes.push(sc);
            seenNodes.add(sc);
            if (++addedScrollers >= 4) break;
          }
        }
      }

      const elements = [];
      const cursor=goalSpec.followNextPage===true && media?.next;
      const adjacent=[];
      const visibleTexts = [];
      let hasAuthBarrier = false;
      let hasCaptchaBarrier = false;
      let hasPaymentBarrier = false;

      // A plain notice may have no role. Witness the text itself, not
      // an on-screen ancestor with hidden or off-screen descendants.
      const visibleFragment = async t => {
        const el = t.parentElement;
        if (!el || effOpacity(el) <= 0.05) return false;
        const range = document.createRange();
        range.selectNodeContents(t);
        const inView = [...range.getClientRects()].some(r => {
          const x = r.left + r.width / 2, y = r.top + r.height / 2;
          return x >= 0 && x < vw && y >= 0 && y < vh;
        });
        if (!inView) return false;
        if (getComputedStyle(el).pointerEvents === "none") {
          // Hit testing skips noninteractive text. Check painted visibility separately.
          if (!("isVisible" in IntersectionObserverEntry.prototype)) throw new Error("RISK_VISIBILITY_UNKNOWN");
          return new Promise((resolve, reject) => {
            const observer = new IntersectionObserver(([entry]) => {
              clearTimeout(deadline);
              observer.disconnect();
              resolve(entry.isIntersecting && entry.isVisible);
            }, {trackVisibility:true, delay:100});
            const deadline = setTimeout(() => {
              observer.disconnect();
              reject(new Error("RISK_VISIBILITY_UNKNOWN"));
            }, 1500);
            observer.observe(el);
          });
        }
        return [...range.getClientRects()].some(r =>
          document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el);
      };
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const blocks = new Map();
      for (let t; (t = walker.nextNode());) {
        if (t.parentElement.closest("script, style, noscript")) continue;
        if (!t.data.trim() && !(media?.engine && t.parentElement.closest(media.text))) continue;
        let block = t.parentElement;
        while (block.parentElement && getComputedStyle(block).display === "inline") block = block.parentElement;
        if (!blocks.has(block)) blocks.set(block, []);
        blocks.get(block).push(t);
      }
      // Resolve all foreground witnesses before combining text. Hidden siblings
      // must neither complete a prompt nor mask a visible one.
      const requestedTextSet = new Set();
      const pushRequested = (val) => {
        if (typeof val === "string") {
          const norm = val.toLowerCase().trim();
          if (norm) requestedTextSet.add(norm);
        }
      };
      pushRequested(goalSpec?.idempotentAnchor);
      for (const c of goalSpec?.conditions ?? []) {
        if (c.kind === "reach_text" || c.kind === "await_stream") {
          pushRequested(c.expectedValue);
        }
        pushRequested(c.alreadySatisfiedText);
        pushRequested(c.confirmedText);
      }
      const requestedText = [...requestedTextSet];
      const search = goalSpec.searchResults;
      const linkText = new Map();
      const triggerText=new Map();
      const cardText=new Map();
      const webSnippets=media?.engine && (goalSpec.goalKind ?? goalSpec.goal_kind)==="web_search";
      const foregroundNodes=new WeakSet();
      const moreText=new Map();
      const modalTexts=[];
      // A node may span clipped lines. Only the requested glyphs can prove reach_text.
      const witnessed=(node,needle)=>{
        const text=node.data.toLowerCase(), range=document.createRange();
        for(let at=text.indexOf(needle);at>=0;at=text.indexOf(needle,at+1)){
          if(at+needle.length>node.length) continue;
          let offset=at, complete=true;
          for(const ch of node.data.slice(at,at+needle.length)){
            range.setStart(node,offset);
            offset+=ch.length;
            range.setEnd(node,offset);
            if(!ch.trim()) continue;
            if(![...range.getClientRects()].some(r=>r.width>0 && r.height>0 &&
                document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===node.parentElement)){
              complete=false;
              break;
            }
          }
          if(complete) return true;
        }
        return false;
      };
      const foreground = await Promise.all([...blocks.values()].map(async parts => {
        const visible = await Promise.all(parts.map(visibleFragment));
        if(!statusTo?.baseline && requestedText.length) parts.forEach((t,i)=>{
          if(!visible[i]) return;
          for(const q of requestedText){
            if(!witnessed(t,q)) continue;
            visibleTexts.push(q);
            if(modalRoot?.contains(t)) modalTexts.push(q);
          }
        });
        if(statusTo?.baseline) parts.forEach((t,i)=>{
          if(!visible[i]) return;
          const article=t.parentElement.closest("article");
          if(!article) return;
          if(!triggerText.has(article)) triggerText.set(article,[]);
          triggerText.get(article).push(t.data.trim());
        });
        if (search) parts.forEach((t,i) => {
          const link = visible[i] && t.parentElement.closest("main a[href]");
          if (link) linkText.set(t,t.data.trim());
        });
        if(media) parts.forEach((t,i)=>{
          if(webSnippets && visible[i]) foregroundNodes.add(t);
          if(visible[i] && goalSpec.loadMore===true && media.more){
            const button=t.parentElement.closest(media.more.selector);
            if(button) moreText.set(button,(moreText.get(button)??"")+t.data);
          }
          const field=visible[i] && t.parentElement.closest(media.text);
          if(field && !field.closest(media.exclude)) cardText.set(t,media.engine ? t.data : t.data.trim());
        });
        return parts.filter((_, i) => visible[i]).map(t => t.data.trim());
      }));
      hasCaptchaBarrier = challenge || foreground.some(text => text.some(s => prompt.test(s)) || prompt.test(text.join("")));
      if (reading) {
        const notices=foreground.map(parts=>parts.join(" "));
        hasAuthBarrier=notices.some(s=>/^(?:sign in|log in|login) to (?:continue|read)|登录后继续/i.test(s));
        hasPaymentBarrier=notices.some(s=>/^(?:subscribe|pay) to (?:continue|read)|付费阅读/i.test(s));
      }
      const recovery = goalSpec?.riskRecovery;
      let recoveryWitness;
      if (recovery) {
        const start = new URL(startUrl);
        const sameSite = start.origin === "null" ? location.href === start.href :
          location.origin === start.origin;
        const anchor = recovery.anchor.trim();
        // Count each occurrence bounded by text nodes, including repeated
        // adjacent inline groups. Do not match a substring of a larger node.
        let count = 0;
        for (const parts of foreground) {
          for (let i=0;i<parts.length;i++) {
            let offset=0;
            for (let j=i;j<parts.length;j++) {
              if (anchor[offset]===" ") offset++;
              if (!anchor.startsWith(parts[j],offset)) break;
              offset+=parts[j].length;
              if (offset===anchor.length) { count++; break; }
            }
          }
        }
        recoveryWitness = {sameSite,count,documentId:String(performance.timeOrigin),
          foreground:document.visibilityState==="visible",revision:st.revision,
          observedMs:Math.floor(performance.now())};
      }

      const currentUrl = new URL(location.href);
      if(!media?.engine || !hasCaptchaBarrier) checkLocation();
      if(challenge) hasCaptchaBarrier=true;
      const itemPath=media?.itemPath && new RegExp(media.itemPath);
      const onResults = search && submitted && currentUrl.origin === new URL(startUrl).origin &&
        currentUrl.pathname === search.path &&
        currentUrl.searchParams.getAll(search.queryParam).length === 1 &&
        currentUrl.searchParams.get(search.queryParam) === query;
      let strictItemCount = 0;
      const looseCandidates = [];
      const computeQueryRelevance = (rawQuery, text, href) => {
        const cleaned = String(rawQuery || "").replace(/\b(?:site|inurl|intitle):[^\s]+/gi, " ").replace(/["()]/g, " ");
        const tokens = [...new Set(cleaned.toLowerCase().split(/[\s,.;:!?/\\|+-]+/).filter(t => t.length >= 2 || /[\u4e00-\u9fff]/.test(t)))];
        if (!tokens.length) return 1;
        const hay = (String(text || "") + " " + String(href || "")).toLowerCase();
        let hit = 0;
        for (const tok of tokens) if (hay.includes(tok)) hit += 1;
        return hit / tokens.length;
      };
      // Stop at the first shared ancestor, even when the adjacent title is offscreen.
      const titleOwners=new WeakMap();
      if(webSnippets) for(const field of document.querySelectorAll(media.text)){
        const title=field.closest("a");
        if(!title) continue;
        for(let parent=title.parentElement;parent;parent=parent.parentElement){
          const owner=titleOwners.get(parent);
          titleOwners.set(parent,owner===undefined || owner===title ? title : null);
        }
      }
      const snippetExclude=webSnippets && `nav,header,footer,[hidden],[aria-hidden=true],${media.exclude},${media.looseExclude}`;
      const snippetFor=title=>{
        if(!webSnippets || title.closest(snippetExclude)) return undefined;
        const range=document.createRange();
        const nearest=title.parentElement.closest('li,article,div');
        for(let root=nearest;root && titleOwners.get(root)===title;root=root.parentElement.closest('li,article,div')){
          // A lone title does not make an outer div a card. Only widen to an
          // explicit card or the result branch immediately below a shared list.
          const explicitCard=root.matches('li,article,[data-card]');
          const listBranch=titleOwners.get(root.parentElement)===null;
          if(root!==nearest && !explicitCard && !listBranch) continue;
          const nodes=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
          let result="";
          for(let t;(t=nodes.nextNode());){
            if(!foregroundNodes.has(t) || t.parentElement.closest(`a,[role=link],h1,h2,h3,h4,h5,h6,[role=heading],${snippetExclude}`)) continue;
            let offset=0;
            if(result && !result.endsWith(" ")) result+=" ";
            for(const ch of t.data){
              range.setStart(t,offset);
              offset+=ch.length;
              range.setEnd(t,offset);
              const exposed=ch.trim() && [...range.getClientRects()].some(r=>r.width>0 && r.height>0 &&
                document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===t.parentElement);
              if(!exposed){
                if(result && !result.endsWith(" ")) result+=" ";
                continue;
              }
              if(result.length+ch.length>320) return result.trim();
              result+=ch;
              if(result.length===320) return result;
            }
          }
          const snippet=result.trim().replace(/\s+/g," ");
          if(snippet || explicitCard || listBranch) return snippet;
        }
      };
      const snippetFields=el=>{
        if(!webSnippets) return {};
        const snippet=snippetFor(el);
        return snippet ? {snippet,snippetStatus:"observed"} : {snippet:null,snippetStatus:"not_present_in_card"};
      };
      const matchRouteItem = (el, witnessPt, selector, excludeSel) => {
        if (!media || hasCaptchaBarrier || !witnessPt || !selector || !el.matches(selector)) return null;
        if (excludeSel && el.closest(excludeSel)) return null;
        const card = media.engine ? el : el.closest(media.card);
        let link = URL.parse(el.href);
        const internal = link?.hostname === currentUrl.hostname;
        const destination = internal && media.destination?.[link.pathname];
        const direct = destination && URL.parse(link.searchParams.get(destination));
        const redirect = internal && !direct && media.redirect === link?.pathname && link.searchParams.get(media.redirectParam);
        if (redirect && /^[A-Za-z0-9_~.+=%-]+$/.test(redirect)) {
          link.search = "";
          link.searchParams.set(media.redirectParam, redirect);
        } else if (destination || redirect) link = direct;
        const matched = media.external ? (!internal || destination || redirect) :
          link?.origin === media.origin && itemPath.test(link.pathname);
        if (!card || !link || !matched || !/^https?:$/.test(link.protocol) || link.username || link.password) return null;
        const text = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        const parts = [];
        for (let t; (t = text.nextNode());) {
          if (cardText.has(t) && t.parentElement.closest(media.engine ? "a" : media.card) === card) parts.push(cardText.get(t));
        }
        const labelText = (media.engine ? parts.join("").replace(/\s+/g, " ") : parts.join(" ")).trim().slice(0, 160);
        if (!labelText) return null;
        return {
          itemKey: link.origin + link.pathname + (media.external ? link.search : ""),
          itemLabel: labelText,
          linkKind: redirect ? "redirect" : "direct",
          href: link.href,
        };
      };
      for (const el of allNodes) {
        const block = reading && blockFor(el);
        const op = effOpacity(el);
        if (op <= 0.05) continue;
        const r = el.getBoundingClientRect();
        const left = Math.max(0, r.left);
        const top = Math.max(0, r.top);
        const right = Math.min(vw, r.right);
        const bottom = Math.min(vh, r.bottom);
        const cw = right - left;
        const ch = bottom - top;
        if (cw < 4 || ch < 4) continue;

        const insetX = Math.min(6, Math.max(1.5, cw * 0.2));
        const insetY = Math.min(6, Math.max(1.5, ch * 0.2));
        const pts = [
          { x: left + cw * 0.5, y: top + ch * 0.5 },
          { x: left + insetX, y: top + insetY },
          { x: right - insetX, y: top + insetY },
          { x: left + insetX, y: bottom - insetY },
          { x: right - insetX, y: bottom - insetY },
        ];
        let witnessPt = null;
        for (const pt of pts) {
          const stack = document.elementsFromPoint(pt.x, pt.y);
          const topHit = stack[0];
          // A hit on an ancestor alone cannot witness a closed details child.
          if (el.contains(topHit ?? null)) {
            if (!modalRoot || modalRoot.contains(el) || modalRoot.contains(topHit)) {
              witnessPt = pt;
              break;
            }
          }
        }

        const exposureState = witnessPt ? "exposed" : "occluded";
        const tag = el.tagName.toLowerCase();
        const inputType = (el.getAttribute("type") || "").toLowerCase();
        const nonTextInputTypes = ["button", "submit", "reset", "checkbox", "radio", "hidden", "file", "range", "color", "image"];
        const editable =
          (tag === "input" && !nonTextInputTypes.includes(inputType)) ||
          tag === "textarea" ||
          el.isContentEditable;
        const role =
          el.getAttribute("data-role") ||
          el.getAttribute("role") ||
          (editable
            ? "textbox"
            : tag === "a"
              ? "link"
              : tag === "button" || (tag === "input" && ["button", "submit", "reset"].includes(inputType))
                ? "button"
                : tag === "input" && (inputType === "checkbox" || inputType === "radio")
                  ? inputType
                  : "generic");
        const toggleLabel =
          tag === "input" && (inputType === "checkbox" || inputType === "radio")
            ? el.labels?.[0]?.innerText || el.closest("label")?.innerText || el.getAttribute("value") || ""
            : "";
        const label = (
          el.getAttribute("aria-label") ||
          el.getAttribute("placeholder") ||
          el.innerText ||
          el.textContent ||
          toggleLabel ||
          (inputType === "password" || inputType === "checkbox" || inputType === "radio" ? "" : el.value) ||
          ""
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 160);

        const expanded = el.getAttribute("aria-expanded");
        const ariaExpanded = expanded === "true" ? true : expanded === "false" ? false : null;
        const ariaControls = el.getAttribute("aria-controls") || "";

        const elemKey = keyFor(el);
        const focused = activeEl === el;
        if (focused) {
          activeElemKey = elemKey;
          activeEditable = editable;
        }

        const explicitKind = media || measureLinks ? "" : el.getAttribute("data-surface-kind") || "";
        let nextHref;
        const numbered=cursor?.numbered && el.matches(cursor.numbered) && el.innerText.trim()===String(pageNumber+1);
        if (cursor && witnessPt && (numbered || el.matches(cursor.link))
            && !el.hasAttribute("download") && !el.target && !el.matches('[aria-disabled="true"]')) {
          const link=URL.parse(el.href);
          const required={...(cursor.fixed??media.fixed),[media.param]:currentUrl.searchParams.get(media.param)};
          if(link && link.origin===currentUrl.origin && link.pathname===currentUrl.pathname &&
              !link.username && !link.password && !link.hash &&
              Object.entries(required).every(([k,v])=>link.searchParams.get(k)===v) &&
              [...link.searchParams.keys()].every(k=>link.searchParams.getAll(k).length===1 &&
                (Object.hasOwn(required,k) || k===cursor.param || cursor.transient?.includes(k)))){
            const value=link.searchParams.get(cursor.param);
            const current=Number(currentUrl.searchParams.get(cursor.param)??cursor.base);
            if(cursor.numbered){
              if(Number.isSafeInteger(Number(value)) && Number(value)>current && String(Number(value))===value){
                if(numbered) adjacent.push(value);
                else nextHref=link.href;
              }
            } else if(value===String(current+cursor.step)) nextHref=link.href;
          }
        }
        let itemKey = search || media || measureLinks ? "" : el.getAttribute("data-item-key") || "";
        let itemLabel = label;
        let linkKind;
        let looseMatch = null;
        const strictMatch = matchRouteItem(el, witnessPt, media?.link, media?.exclude);
        if (strictMatch) {
          itemKey = strictMatch.itemKey;
          itemLabel = strictMatch.itemLabel;
          linkKind = strictMatch.linkKind;
          strictItemCount += 1;
        } else if (media?.looseLink) {
          const cand = matchRouteItem(el, witnessPt, media.looseLink, media.looseExclude || media.exclude);
          if (cand) {
            const relevance = computeQueryRelevance(currentUrl.searchParams.get(media.param), cand.itemLabel, cand.href);
            const floor = typeof media.minRelevance === "number" ? media.minRelevance : 0.25;
            if (relevance >= floor) looseMatch = { ...cand, relevance: Number(relevance.toFixed(3)) };
          }
        }
        if (search && witnessPt && tag === "a" && !st.beforeSearch?.has(el) &&
            el.closest("main") && el.hasAttribute("href")) {
          const link = URL.parse(el.getAttribute("href"), document.baseURI);
          if (link && link.origin === currentUrl.origin && !link.username && !link.password &&
              link.pathname.startsWith(search.itemPathPrefix) &&
              link.pathname.length > search.itemPathPrefix.length) {
            const text = document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
            const parts = [];
            for (let t; (t=text.nextNode());) if (linkText.has(t)) parts.push(linkText.get(t));
            itemLabel = parts.join(" ").trim().slice(0,160);
            const key = link.origin + link.pathname;
            if (!submitted) seenBeforeSubmit.push(key);
            else if (onResults && !link.search && itemLabel && !oldLinks.has(key)) itemKey = key;
          }
        }
        if (reading) itemKey = block?.key ?? "";
        let surfaceKind = reading ? (itemKey ? "item" : "control") : nextHref ? "next_page" : explicitKind;
        // CSS capitalization changes innerText but leaves the witnessed text nodes unchanged.
        if(witnessPt && moreText.has(el) &&
            moreText.get(el).trim().replace(/\s+/g," ").toLowerCase()===media.more.label.toLowerCase() &&
            el.innerText.trim().replace(/\s+/g," ")===media.more.label &&
            label===media.more.label && !el.form && !el.closest("a[href]") && !el.querySelector("a[href]") &&
            !el.matches(':disabled,[aria-disabled="true"],[aria-busy="true"]')) surfaceKind="load_more";
        if (!surfaceKind) {
          if (itemKey && !search) surfaceKind = "item";
          else if (editable) surfaceKind = "input";
          else if (modalRoot && modalRoot.contains(el) && /^(?:close|dismiss|cancel|got it|ok|agree|allow|accept(?:\s+(?:all|cookies?|selected))?|关闭|跳过|取消|同意|接受|全部接受|确定|×)$/i.test(label.trim())) {
            surfaceKind = "dismiss";
          } else if (modalRoot && modalRoot.contains(el) && /(?:close|dismiss|cancel|got it|accept(?:\s+(?:all|cookies?))?|关闭|跳过|取消|同意|接受|全部接受|×)/i.test(label)) {
            surfaceKind = "dismiss";
          } else if (/(pay now|confirm payment|立即支付|确认付款|place order & pay)/i.test(label)) {
            surfaceKind = "payment";
          } else if (inputType === "password" || /(captcha|verify human|扫码登录|安全验证)/i.test(label)) {
            surfaceKind = "auth";
          } else if (itemKey) surfaceKind = "item";
          else if (["button", "a", "select"].includes(tag) || ["button", "link", "menuitem_trigger", "checkbox", "radio", "switch"].includes(role)) {
            surfaceKind = "control";
          } else {
            surfaceKind = "content";
          }
        }

        if (exposureState === "exposed") {
          if (surfaceKind === "payment") hasPaymentBarrier = true;
          if (surfaceKind === "auth" || inputType === "password") hasAuthBarrier = true;
          if (/(captcha|验证码|verify human)/i.test(label)) hasCaptchaBarrier = true;
        }

        const semanticContainerEl = el.closest("[data-card], article, li, tr, section");
        const containerEl =
          semanticContainerEl ||
          (!statusTo && goalSpec?.goalKind !== "feed_cruise" ? el.closest("form") : null);
        const containerElemKey = containerEl && containerEl !== el ? keyFor(containerEl) : "";
        const containerText = containerEl ? (containerEl.innerText || containerEl.textContent || "") : "";
        let containerMatchState = "none";
        const filter = goalSpec?.containerFilter;
        if (filter && semanticContainerEl) {
          const inc = Array.isArray(filter.mustInclude) ? filter.mustInclude : [];
          const exc = Array.isArray(filter.mustExclude) ? filter.mustExclude : [];
          const low = containerText.toLowerCase();
          if (!low.trim()) containerMatchState = "unresolved";
          else if (exc.some((x) => x && low.includes(String(x).toLowerCase()))) containerMatchState = "excluded";
          else if (inc.length > 0) {
            containerMatchState = inc.every((x) => low.includes(String(x).toLowerCase()))
              ? "confirmed"
              : "unresolved";
          } else {
            containerMatchState = "confirmed";
          }
        }

        let targetSlotName = el.getAttribute("data-slot") || el.getAttribute("name") || "";
        const currentValue = editable ? String(el.value ?? el.textContent ?? "") : "";
        let goalMatchScore = 0;
        if (goalSpec?.goalKind === "feed_cruise") {
          const cs = goalSpec.cruiseSpec || {};
          const commentsTop = Number(cs.commentsTop ?? 5);
          const filterTokens = String(cs.filter || "").toLowerCase().split(/\s+/).filter(Boolean);
          const inModalNow = Boolean(modalRoot && modalRoot.contains(el));
          const startParsed = startUrl ? URL.parse(startUrl) : null;
          const inSameTabDetail = Boolean(
            startParsed &&
            currentUrl.origin === startParsed.origin &&
            (currentUrl.pathname !== startParsed.pathname || currentUrl.search !== startParsed.search) &&
            (/(?:item\?id=|\/s\/|\/comments?\/|\/posts?\/|\/stor(?:y|ies)\/|\/details?\/|\/articles?\/|\/p\/|\/t\/|[?&](?:id|post|story)=)/i.test(currentUrl.href) ||
              Boolean(document.querySelector("[data-comment], [role='comment'], .commtext, tr.comtr, .comment"))),
          );
          const inDetailNow = inModalNow || stackDepthArg > 1;
          const inFeedDetailNow = inDetailNow || inSameTabDetail;
          const postScope =
            (modalRoot && (modalRoot.getAttribute("data-post-id") || modalRoot.id)) ||
            (currentUrl.searchParams.get("id") || location.pathname).replace(/[^a-zA-Z0-9_-]/g, "_") ||
            "post";
          if (!inFeedDetailNow && !editable) {
            const isSemanticListStory =
              tag === "li" &&
              !el.closest("nav, header, footer") &&
              !el.classList.contains("comments_subtree") &&
              (el.classList.contains("story") || Boolean(el.id)) &&
              ch >= 24 &&
              Boolean(el.querySelector("a[href]"));
            const isTableStoryRow =
              tag === "tr" &&
              el.classList.contains("athing") &&
              !el.classList.contains("comtr") &&
              ch >= 14 &&
              Boolean(el.querySelector("a[href]"));
            const isArticleCard =
              (tag === "article" || role === "article" || el.hasAttribute("data-card")) &&
              ch >= 36;
            const isCardRoot =
              (isArticleCard || isSemanticListStory || isTableStoryRow) &&
              (el.innerText || "").trim().length >= 8;
            if (isCardRoot && !itemKey && surfaceKind !== "control") {
              const cid = el.getAttribute("data-card") || el.id || elemKey;
              itemKey = cid.startsWith("card:") ? cid : `card:${cid}`;
              surfaceKind = "item";
            }
            if (!targetSlotName && surfaceKind === "control" && containerEl) {
              const ownerEl =
                containerEl.tagName === "TR" &&
                !containerEl.id &&
                containerEl.previousElementSibling?.tagName === "TR" &&
                containerEl.previousElementSibling.classList.contains("athing")
                  ? containerEl.previousElementSibling
                  : containerEl;
              const linkHref = tag === "a" ? el.getAttribute("href") || "" : "";
              const linkUrl = linkHref ? URL.parse(linkHref, document.baseURI) : null;
              const sameOriginLink = !linkUrl || linkUrl.origin === currentUrl.origin;
              const isNavChrome = Boolean(el.closest("nav, header, footer")) ||
                /^(?:hide|past|new|threads|comments|ask|show|jobs|submit|login|up|vote|flag|user|domain)$/i.test(label.trim());
              const linkRel = (el.getAttribute("rel") || "").toLowerCase();
              const linkPath = linkUrl ? linkUrl.pathname.toLowerCase() : "";
              const isSecondaryMetadataLink =
                /\b(?:tag|author|bookmark)\b/.test(linkRel) ||
                /^\/(?:domains?|origins?|tags?|topics?|labels?|authors?|users?|profiles?|categor(?:y|ies)|sections?|channels?|members?|badges?)\//i.test(linkPath);
              const isDiscussionCue =
                /(?:\b\d+\s+comments?\b|\bdiscuss\b|\bcomments?\b|item\?id=|\/s\/|\/comments\/)/i.test(
                  `${label} ${linkHref}`,
                );
              const tableFeedNeedsSameOrigin = ownerEl.tagName === "TR" && ownerEl.classList.contains("athing");
              if (!isNavChrome && !isSecondaryMetadataLink && (!tableFeedNeedsSameOrigin || (sameOriginLink && isDiscussionCue)) && (sameOriginLink || tag === "button" || !ownerEl.querySelector(`a[href^="/"], a[href^="item?"], a[href^="${currentUrl.origin}"]`))) {
                const cid =
                  ownerEl.getAttribute("data-card") ||
                  (ownerEl.getAttribute("data-item-key") || "").replace(/^card:/, "") ||
                  ownerEl.id ||
                  (ownerEl === containerEl ? containerElemKey : keyFor(ownerEl));
                if (cid) targetSlotName = `drill:card:${cid.replace(/^card:/, "")}`;
              }
            }
            if (targetSlotName.startsWith("drill:card:")) {
              const ownerText =
                containerEl?.tagName === "TR" &&
                !containerEl.id &&
                containerEl.previousElementSibling?.classList.contains("athing")
                  ? `${containerEl.previousElementSibling.innerText || ""} ${containerText}`
                  : containerText;
              const hay = `${ownerText} ${label}`.toLowerCase();
              const discBonus = /(?:\b\d+\s+comments?\b|\bdiscuss\b|item\?id=|\/s\/)/i.test(`${label} ${el.getAttribute("href") || ""}`) ? 0.06 : 0;
              if (filterTokens.length === 0) {
                containerMatchState = "confirmed";
                goalMatchScore = Math.max(goalMatchScore, Math.min(0.96, 0.80 + discBonus));
              } else if (filterTokens.every((tk) => hay.includes(tk))) {
                containerMatchState = "confirmed";
                goalMatchScore = Math.max(goalMatchScore, Math.min(0.98, 0.86 + discBonus + 0.04 * filterTokens.length));
              } else {
                containerMatchState = "excluded";
                goalMatchScore = 0.05;
              }
            }
          } else if (inFeedDetailNow && !editable) {
            const ariaLbl = el.getAttribute("aria-label") || "";
            if (
              targetSlotName === "carousel_next" ||
              ((tag === "button" || role === "button") &&
                (/^(next( slide| image| photo)?|›|»|>|下一张)$/i.test(label.trim()) ||
                  /next (slide|image|photo)/i.test(ariaLbl)))
            ) {
              targetSlotName = "carousel_next";
              surfaceKind = "control";
              goalMatchScore = Math.max(goalMatchScore, 0.92);
            } else if (
              !itemKey &&
              (el.hasAttribute("data-slide") ||
                (el.getAttribute("aria-roledescription") || "").toLowerCase().includes("slide") ||
                tag === "figure")
            ) {
              const sid = el.getAttribute("data-slide") || el.id || elemKey;
              itemKey = `slide:${postScope}:${sid}`;
              surfaceKind = "item";
            } else if (
              !itemKey &&
              commentsTop > 0 &&
              (el.hasAttribute("data-comment") ||
                role === "comment" ||
                ((el.classList.contains("commtext") ||
                  (tag === "tr" && el.classList.contains("comtr")) ||
                  (el.classList.contains("comment") && !el.closest("form"))) &&
                  (el.innerText || "").trim().length >= 4))
            ) {
              const cmOwner = el.closest("tr.comtr[id], li[id], .comment[id]") || el;
              const cmid = el.getAttribute("data-comment") || cmOwner.id || el.id || elemKey;
              itemKey = `comment:${postScope}:${cmid}`;
              surfaceKind = "item";
            } else if (
              !itemKey &&
              surfaceKind !== "control" &&
              ((tag === "tr" && el.classList.contains("athing") && !el.classList.contains("comtr")) ||
                (tag === "li" && el.classList.contains("story") && !el.classList.contains("comments_subtree")) ||
                ((tag === "article" || tag === "h1" || el.hasAttribute("data-detail-header")) &&
                  !el.closest("nav, header, footer, [role='comment'], .comment, tr.comtr"))) &&
              (el.innerText || "").trim().length >= 6
            ) {
              const did = el.getAttribute("data-detail-header") || el.getAttribute("data-card") || el.id || postScope;
              itemKey = `detail:${postScope}:${did}`;
              surfaceKind = "item";
            }
            if (commentsTop === 0 && itemKey.startsWith("comment:")) {
              itemKey = "";
              if (surfaceKind === "item") surfaceKind = "content";
            }
          }
        }
        const itemFieldsJson = block ? JSON.stringify(block) : itemKey
          ? JSON.stringify({ key: itemKey, label:itemLabel, ...(media ? {query:currentUrl.searchParams.get(media.param)} : search ? {query} : {}),
              ...snippetFields(el),
              ...(media?.engine ? {engine:media.engine,linkKind} : {}),
              ...(media?.more && goalSpec.loadMore===true ? {batch} : {}),
              ...(media && goalSpec.followNextPage===true ? {page:pageNumber} : {}) })
          : "{}";

        for (const cond of Array.isArray(goalSpec?.conditions) ? goalSpec.conditions : []) {
          if (cond.kind === "fill_slot" && editable) {
            if (cond.slotName && targetSlotName === cond.slotName) goalMatchScore = Math.max(goalMatchScore, 0.96);
            else if (cond.slotName && label.toLowerCase().includes(String(cond.slotName).toLowerCase())) {
              goalMatchScore = Math.max(goalMatchScore, 0.88);
            }
          } else if (cond.kind === "click_target" && !editable) {
            const exp = String(cond.expectedValue || "").toLowerCase().trim();
            if (exp && label.toLowerCase() === exp) goalMatchScore = Math.max(goalMatchScore, 0.96);
            else if (exp && label.toLowerCase().includes(exp)) goalMatchScore = Math.max(goalMatchScore, 0.86);
          }
        }

        if (looseMatch) {
          looseCandidates.push({
            idx: elements.length,
            itemKey: looseMatch.itemKey,
            fieldsJson: JSON.stringify({
              key: looseMatch.itemKey,
              label: looseMatch.itemLabel,
              ...snippetFields(el),
              query: currentUrl.searchParams.get(media.param),
              ...(media?.engine ? { engine: media.engine, linkKind: looseMatch.linkKind, matchTier: "loose", relevance: looseMatch.relevance } : {}),
              ...(media?.more && goalSpec.loadMore === true ? { batch } : {}),
              ...(media && goalSpec.followNextPage === true ? { page: pageNumber } : {}),
            }),
          });
        }
        elements.push({
          observedHref: measureLinks && witnessPt && tag === "a" && el.hasAttribute("href") && !el.hasAttribute("download")
            ? el.href : undefined,
          nextHref,
          elemKey,
          containerElemKey,
          containerMatchState,
          tag,
          role,
          inputType,
          surfaceKind,
          exposureState,
          enabled: !el.disabled && el.getAttribute("aria-disabled") !== "true",
          editable,
          focused,
          inModal: Boolean(modalRoot && modalRoot.contains(el)),
          clippedX: Number(left.toFixed(2)),
          clippedY: Number(top.toFixed(2)),
          clippedW: Number(cw.toFixed(2)),
          clippedH: Number(ch.toFixed(2)),
          hitX: Number((witnessPt ? witnessPt.x : left + cw * 0.5).toFixed(2)),
          hitY: Number((witnessPt ? witnessPt.y : top + ch * 0.5).toFixed(2)),
          effectiveOpacity: Number(op.toFixed(3)),
          visibleLabel: label,
          ariaExpanded, ariaControls,
          scrollableAxes: (() => {
            const explicitAxes = (el.getAttribute("data-scrollable-axes") || "").toLowerCase();
            if (explicitAxes === "x" || explicitAxes === "y" || explicitAxes === "xy") {
              const remX = el.scrollWidth <= el.clientWidth + 2 || el.scrollLeft < el.scrollWidth - el.clientWidth - 2;
              const remY = el.scrollHeight <= el.clientHeight + 2 || el.scrollTop < el.scrollHeight - el.clientHeight - 2;
              const hasX = explicitAxes.includes("x") && remX;
              const hasY = explicitAxes.includes("y") && remY;
              return hasX && hasY ? "xy" : hasX ? "x" : hasY ? "y" : "none";
            }
            if (media || reading) return "none";
            const cs = getComputedStyle(el);
            const canX = (cs.overflowX === "auto" || cs.overflowX === "scroll") && el.scrollWidth > el.clientWidth + 4 && el.scrollLeft < el.scrollWidth - el.clientWidth - 2;
            const canY = (cs.overflowY === "auto" || cs.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 4 && el.scrollTop < el.scrollHeight - el.clientHeight - 2;
            return canX && canY ? "xy" : canX ? "x" : canY ? "y" : "none";
          })(),
          domObservation: true, revealWord: revealWord.test(label),
          riskText: riskText.test(`${label} ${el.getAttribute("aria-label") || ""} ${el.innerText || ""}`),
          allowRevealNav: goalSpec.allowRevealNav !== false,
          sameOrigin: tag === "a" && el.origin === location.origin,
          riskPath: tag === "a" && riskPath.test(el.pathname),
          ariaLabel:statusTo?.relation && exposureState==="exposed" ? el.getAttribute("aria-label") : undefined,
          currentValue,
          targetSlotName,
          goalMatchScore,
          itemKey,
          itemFieldsJson,
        });
      }
      if (strictItemCount === 0 && looseCandidates.length > 0) {
        for (const lc of looseCandidates) {
          const row = elements[lc.idx];
          if (row && row.exposureState === "exposed") {
            row.itemKey = lc.itemKey;
            row.surfaceKind = "item";
            row.itemFieldsJson = lc.fieldsJson;
          }
        }
      }

      const visualLoading = Boolean(
        document.querySelector("[aria-busy='true'], [data-loading='true'], .spinner, .loading"),
      );
      // A status must be painted, not merely named by aria-label or a hidden child.
      let edge = null;
      let observedOwner=null;
      const statusNodes = owner => owner.querySelectorAll('[role~="status" i],[data-role~="status" i],output');
      const paintedValue = async (item, el) =>
        item?.exposureState === "exposed" && el?.childNodes.length === 1 &&
        el.firstChild.nodeType === Node.TEXT_NODE && await visibleFragment(el.firstChild)
          ? el.firstChild.data.trim() : "";
      if(statusTo?.baseline) visibleTexts.length=0;
      if (statusTo?.baseline && !unassessedRegions.length && !hasBlockingModal) {
        // Missing is observable only inside a unique, fully in-view card.
        // Non-visible descendants can veto absence but never prove a target.
        const owners=elements.filter(e=>e.tag==="article" && e.exposureState==="exposed" &&
          st.keyToWeak.get(e.elemKey)?.deref()?.getAttribute("aria-label")===statusTo.anchor);
        const key=owners.length===1 && owners[0].elemKey;
        const owner=key && st.keyToWeak.get(key)?.deref();
        const box=owner && owner.getBoundingClientRect();
        if(box && box.left>=0 && box.top>=0 && box.right<=vw && box.bottom<=vh &&
            triggerText.get(owner)?.includes(statusTo.anchor)){
          observedOwner=JSON.stringify([performance.timeOrigin,st.docEpoch,key]);
          visibleTexts.push(...triggerText.get(owner));
          const nodes=owner.querySelectorAll("button");
          const node=nodes.length===1 && nodes[0];
          const target=node && elements.find(e=>e.elemKey===keyFor(node) && e.containerElemKey===key &&
            e.exposureState==="exposed" && e.visibleLabel===goalSpec.conditions[0].expectedValue);
          if(!nodes.length || (target && await paintedValue(target,node)===target.visibleLabel)){
            const available=!!target && !node.matches(":disabled") && !node.closest('[inert],[aria-disabled="true" i]');
            edge={target:target?.elemKey || key,available,busy:owner.getAttribute("aria-busy")==="true",
              binding:JSON.stringify([performance.timeOrigin,st.docEpoch,vw,vh,scrollX,scrollY,key,
                statusTo.baseline==="absent" ? null : target?.elemKey]),
              value:!node?"absent":available?"enabled":"disabled"};
            if(statusTo.source){
              const statuses=statusNodes(owner);
              const source=statuses.length===1 && statuses[0];
              const witness=source && elements.find(e=>e.elemKey===keyFor(source) && e.containerElemKey===key);
              if(!target) edge=null;
              else if(!statuses.length && !st.triggerSource){
                edge.value="statusAbsent";
                edge.available=false;
              } else if(witness && source!==node && !node.contains(source) &&
                  source.getAttribute("role")==="status" &&
                  await paintedValue(witness,source)===statusTo.source &&
                  (!st.triggerSource || st.triggerSource===witness.elemKey)){
                st.triggerSource=witness.elemKey;
                edge.sourceKey=witness.elemKey;
              } else edge=null;
            }
          }
        }
      } else if (statusTo && !unassessedRegions.length && !hasBlockingModal) {
        const targets = elements.filter(e => e.tag === "button" &&
          e.visibleLabel === goalSpec.conditions[0].expectedValue);
        const relations = {
          BIND_UNIQUE_OWNER(request) {
            const anchors=elements.filter(e=>e.ariaLabel===request.anchor);
            if (anchors.length!==1 || !anchors[0].containerElemKey) return null;
            const {elemKey:anchorKey,containerElemKey:ownerKey}=anchors[0];
            return {...request,anchorKey,ownerKey};
          },
        };
        const request=statusTo.relation;
        if (request && !Object.hasOwn(relations,request.operation)) throw new Error("UNKNOWN_RELATION_OPERATION");
        const relation=request && relations[request.operation](request);
        const scoped=request ? targets.filter(e=>e.containerElemKey===relation?.ownerKey &&
          e.exposureState==="exposed") : targets;
        const target = scoped.length===1 && scoped[0].elemKey!==relation?.anchorKey ? scoped[0] : null;
        if (target?.containerElemKey) {
          const owner = st.keyToWeak.get(target.containerElemKey)?.deref();
          const statuses = elements.filter(e => e.role === "status" &&
            e.containerElemKey === target.containerElemKey);
          const status = statuses.length === 1 ? statuses[0] : null;
          const node = status && st.keyToWeak.get(status.elemKey)?.deref();
          const binding = key => JSON.stringify([performance.timeOrigin,st.docEpoch,vw,vh,scrollX,scrollY,
            target.containerElemKey,key,target.elemKey,...(relation?[relation.anchorKey]:[])]);
          const facts = {target:target.elemKey,relation,busy:owner?.getAttribute("aria-busy") === "true",
            available:target.enabled && target.exposureState === "exposed"};
          const removal = statusTo.removed === true;
          const box = owner?.getBoundingClientRect();
          const inViewport = box && box.left >= 0 && box.top >= 0 && box.right <= vw && box.bottom <= vh;
          // An empty projection is not proof of removal. Keep the single witnessed
          // node for this document and use other descendants only as a veto.
          // ARIA role is a token list. A hidden fallback must still veto absence.
          const possibleStatuses = removal && inViewport
            ? statusNodes(owner) : null;
          if (statusTo.names) {
            const readings = [];
            const ariaBool = (el,attr) => {
              const raw=el.getAttribute(attr)?.toLowerCase();
              return raw==="true" ? true : raw==="false" ? false : undefined;
            };
            const conflict = Symbol("conflict");
            const readers = {
              READ_EXPOSURE:()=>true,
              READ_FOCUS:(_el,_attribute,item)=>item.focused,
              READ_ENABLED:el=>{
                if (el.matches(":disabled") || el.closest('[inert],[aria-disabled="true" i]')) return false;
                if (el.hasAttribute("aria-disabled") && ariaBool(el,"aria-disabled")===undefined) return;
                return true;
              },
              READ_CHECKED:el=>{
                if (el.indeterminate) {
                  const raw=el.getAttribute("aria-checked")?.toLowerCase();
                  return raw===undefined || raw==="mixed" ? undefined : conflict;
                }
                if (el.hasAttribute("aria-checked") && ariaBool(el,"aria-checked")!==el.checked) return conflict;
                return el.checked;
              },
              READ_ARIA_BOOL:ariaBool,
            };
            const sameCard = elements.filter(e=>e.containerElemKey===target.containerElemKey);
            for (const request of statusTo.names) {
              const query = typeof request==="string" ? {name:request} :
                {name:request.name,property:request.property};
              const {name,property} = query;
              if (property && !Object.hasOwn(readers,request.operation))
                throw new Error("UNKNOWN_PROPERTY_OPERATION");
              const matches = (property ? sameCard : statuses).filter(s =>
                (!property || s.exposureState==="exposed") &&
                st.keyToWeak.get(s.elemKey)?.deref()?.getAttribute("aria-label") === name);
              if (matches.length !== 1 || (property && matches[0].elemKey===target.elemKey)) {
                readings.push({...query,state:matches.length ? "conflict" : "unknown"});
                continue;
              }
              const key = matches[0].elemKey;
              const el = st.keyToWeak.get(key)?.deref();
              const value = property ?
                (el?.matches(request.selector) ? readers[request.operation](el,request.attribute,matches[0]) : undefined) :
                await paintedValue(matches[0], el);
              if (value===conflict) readings.push({...query,key,state:"conflict"});
              else if (value===undefined || value==="") readings.push({...query,key,state:"unknown"});
              else readings.push({...query,key,state:"known",value});
            }
            edge = {...facts,binding:binding(readings.map(r=>r.key)),facts:readings};
          } else if (possibleStatuses?.length === 0 && st.removal && !st.removal.node.isConnected && !statuses.length) {
            edge = {...facts,binding:binding(st.removal.key),removed:true};
          } else if (await paintedValue(status,node) &&
              (!removal || (possibleStatuses?.length === 1 && possibleStatuses[0] === node))) {
            if (removal && !st.removal) st.removal = {node,key:status.elemKey};
            edge = {...facts,binding:binding(status.elemKey),value:node.firstChild.data.trim()};
          }
        }
      }

      if(cursor?.numbered) for(const el of elements){
        if(el.nextHref && (adjacent.length!==1 || new URL(el.nextHref).searchParams.get(cursor.param)!==adjacent[0])){
          delete el.nextHref;
          el.surfaceKind="control";
        }
      }
      const validationErrorCount = Array.from(
        document.querySelectorAll("[aria-invalid='true'], [data-validation-error='true'], .field-error"),
      ).filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width >= 4 && r.height >= 4 && effOpacity(el) > 0.05;
      }).length;
      const hasErrorAlert = Array.from(
        document.querySelectorAll("[role='alert'], [data-error-toast='true']"),
      ).some((el) => {
        const r = el.getBoundingClientRect();
        return r.width >= 4 && r.height >= 4 && effOpacity(el) > 0.05;
      });
      const streamNodes = Array.from(
        document.querySelectorAll("[data-stream-active], [data-stream='true'], progress, [role='progressbar']"),
      ).filter((el) => effOpacity(el) > 0.05);
      const streamActive = streamNodes.some(
        (el) =>
          el.getAttribute("data-stream-active") === "true" ||
          (el.getAttribute("aria-busy") === "true" && el.getAttribute("data-stream") === "true"),
      );
      let streamProgress = 0;
      for (const el of streamNodes) {
        const valAttr = Number(el.getAttribute("aria-valuenow") ?? el.getAttribute("value") ?? 0);
        if (Number.isFinite(valAttr) && valAttr > 0) streamProgress += Math.round(valAttr);
        streamProgress += (el.innerText || el.textContent || "").trim().length;
      }
      if(!media?.engine || !hasCaptchaBarrier) checkLocation();
      if(challenge) hasCaptchaBarrier=true;
      return {
        listingPage:measureLinks ? location.href : undefined,
        pageUrl:media && goalSpec.followNextPage===true ? location.href : undefined,
        edge,recoveryWitness,observedRevision,
        docEpoch: st.docEpoch,
        frameRev: st.frameRev,
        vw,
        vh,
        scrollX,
        scrollY,
        maxScrollY,
        activeElemKey,
        activeEditable,
        hasBlockingModal,
        hasAuthBarrier,
        hasCaptchaBarrier,
        hasPaymentBarrier,
        visualLoading,
        inflightMutations: st.inflightMutations || 0,
        unassessedBlockingGap,
        unassessedRegions,
        proofOwner:observedOwner,
        visibleTexts, modalTexts, hasForegroundText:foreground.some(parts=>parts.some(Boolean)),
        validationErrorCount,
        hasErrorAlert,
        streamActive,
        streamProgress,
        seenBeforeSubmit,
        elements,
      };
    }, {goalSpec: goal, wordSource: revealWord.source, textSource: riskText.source,
      pathSource: riskPath.source, riskSource: riskPrompt.source, statusTo, startUrl:expectedUrl, submitted, query,pageNumber,
        prior:[...priorLinks],media:space.media,batch,measureLinks:Boolean(listing),stackDepthArg:windowStack.length,
        readRegion:readRegion ?? null});
    if(goal.goalKind==="page_read") {
      let available=remainingChars;
      let slots=(goal.conditions[0].targetCount ?? 60)-extracted.size;
      for(const row of snapshot.elements) {
        if(!row.itemKey || row.exposureState!=="exposed") continue;
        if(extracted.has(row.itemKey) || !available || !slots) {
          row.itemKey=""; row.surfaceKind="control"; row.itemFieldsJson="{}";
          continue;
        }
        const fields=JSON.parse(row.itemFieldsJson);
        const chars=Array.from(fields.text);
        const limit=Math.min(available,["code","table"].includes(fields.blockKind)?4000:available);
        fields.truncated=chars.length>limit;
        fields.text=chars.slice(0,limit).join("");
        available-=Math.min(limit,chars.length);
        slots--;
        row.itemFieldsJson=JSON.stringify(fields);
      }
    }
    if(trigger){
      started??=performance.now();
      proofOwner??=snapshot.proofOwner;
      if(snapshot.proofOwner!==proofOwner) snapshot.visibleTexts=[];
      revision=snapshot.observedRevision;
      if(snapshot.edge) snapshot.edge.elapsedMs=Math.floor(performance.now()-started);
    }
    delete snapshot.proofOwner;
    delete snapshot.observedRevision;
    if(more){
      const buttons=snapshot.elements.filter(e=>e.surfaceKind==="load_more");
      // A rerendered button or duplicate batch cannot authorize another click.
      if(buttons.length!==1 || (extracted.size===loadedThrough &&
          !snapshot.elements.some(e=>e.itemKey && !extracted.has(e.itemKey)))){
        for(const button of buttons) button.surfaceKind="control";
      }
    }
    const links=snapshot.elements.filter(e=>e.nextHref);
    nextWitness=links.length===1 ? {key:links[0].elemKey,href:links[0].nextHref,
      items:new Set(snapshot.elements.filter(e=>e.itemKey).map(e=>e.itemKey)),
      epoch:snapshot.docEpoch,rev:snapshot.frameRev} : undefined;
    // Navigate with the exact witnessed URL. Only stable query and cursor fields leave the driver.
    const receiptUrl=href=>{
      const transient=space.media?.next?.transient;
      if(!transient) return href;
      const stable=new URL(href);
      for(const key of transient) stable.searchParams.delete(key);
      return stable.href;
    };
    if(snapshot.pageUrl) snapshot.pageUrl=snapshot.hasCaptchaBarrier && snapshot.pageUrl!==expectedUrl
      ? new URL(snapshot.pageUrl).origin : receiptUrl(snapshot.pageUrl);
    if(nextWitness) snapshot.nextPage={key:nextWitness.key,href:receiptUrl(nextWitness.href)};
    for (const link of links) delete link.nextHref;
    for (const key of snapshot.seenBeforeSubmit) priorLinks.add(key);
    delete snapshot.seenBeforeSubmit;
    const activeLayer = windowStack[windowStack.length - 1];
    if (windowStack.length === 1) {
      if (snapshot.hasBlockingModal) {
        if (modalAnchorScrollY === null) {
          modalAnchorScrollY = lastRootScrollY;
        }
      } else {
        if (modalAnchorScrollY !== null) {
          if (Math.abs(snapshot.scrollY - modalAnchorScrollY) > 1) {
            await page.evaluate((sy) => window.scrollTo(0, sy), modalAnchorScrollY).catch(() => {});
            snapshot.scrollY = modalAnchorScrollY;
          }
          modalAnchorScrollY = null;
        }
        lastRootScrollY = snapshot.scrollY;
      }
    }
    snapshot.stackDepth = windowStack.length;
    snapshot.surfaceLayerKind =
      windowStack.length > 1
        ? activeLayer.layerKind
        : snapshot.hasBlockingModal
          ? "modal_drawer"
          : "root_page";
    snapshot.anchorScrollY =
      windowStack.length > 1
        ? Number(activeLayer.anchorScrollY || 0)
        : snapshot.hasBlockingModal && modalAnchorScrollY !== null
          ? Number(modalAnchorScrollY)
          : 0;
    for (const row of snapshot.elements) {
      if (vaultCtx.containsAnySecret(row.visibleLabel)) {
        row.visibleLabel = "";
      }
      if (row.editable) {
        row.currentValue = vaultCtx.sanitizeObservedValue(
          row.currentValue,
          row.inputType,
          row.targetSlotName,
        );
      }
    }
    snapshot.visibleTexts = snapshot.visibleTexts.filter((t) => !vaultCtx.containsAnySecret(t));
    snapshot.modalTexts = snapshot.modalTexts.filter((t) => !vaultCtx.containsAnySecret(t));
    lastElements = snapshot.elements;
    lastEdge = snapshot.edge;
    return snapshot;
  };

  let awaitingResults=Boolean(space.media);
  const observeInPage=async watchMs=>{
    if(!awaitingResults) return captureFrame(watchMs);
    awaitingResults=false;
    // Reuse the full foreground check while the result list renders. A barrier
    // seen before the first item is terminal even if it disappears later.
    const deadline=Date.now()+(space.media?.engine ? TIMING.SEARCH.web : TIMING.SEARCH.media);
    let frame=await captureFrame();
    while(!frame.hasCaptchaBarrier && !frame.hasAuthBarrier && !frame.hasPaymentBarrier &&
          !frame.hasBlockingModal && !frame.elements.some(e=>e.itemKey && !extracted.has(e.itemKey)) &&
          !(more && batch>1 && frame.scrollY<frame.maxScrollY-2) && Date.now()<deadline){
      frame=await captureFrame(Math.min(TIMING.SEARCH.check,Math.max(1,deadline-Date.now())));
    }
    return frame;
  };

  const hasProof=frame=>frame.visibleTexts.some(text=>
    text.toLowerCase().includes(goal.conditions[1].expectedValue.toLowerCase()));
  const interrupted=frame=>frame.hasAuthBarrier || frame.hasPaymentBarrier || frame.hasCaptchaBarrier ||
    frame.hasBlockingModal || frame.unassessedBlockingGap;
  const isLocalOrMock = isLocalOrMockRuntime(url);
  return {
    mode: spaceFn===isolatedChrome ? "chrome" : "ego-browser",
    observe: observeInPage,
    async actuate(cmd) {
      const t0 = Date.now();
      const op = cmd.op;
      const timing=TIMING[op];
      const pacingProfile = cmd.pacingProfile || "SkimCruise";
      const dwellMult = Number(cmd.dwellMultiplier || 1.0);
      const timeScale = resolveTimeScale(cmd.kinematicsMode || "auto", isLocalOrMock);
      const next=op==="BROWSER_NAV_OP" && cmd.navKind==="next";
      const loadingMore=more && op==="MOUSE_CLICK_AT";
      if (listing && !listing.ops.includes(op)) throw new Error("LISTING_OP_NOT_AUTHORIZED");
      if (goal.goalKind==="page_read" && !SEARCH_READ_OPS.has(op)) throw new Error("PAGE_READ_ONLY");
      if (space.media && !SEARCH_READ_OPS.has(op) && !next && !loadingMore) throw new Error("MEDIA_READ_ONLY");
      const previous=nextWitness;
      const priorElements = lastElements;
      const boundEdge = lastEdge;
      const frameNow = await observeInPage();
      if (listing?.blockers.some(key=>frameNow[key]!==false) || frameNow.hasCaptchaBarrier || (goal.goalKind==="page_read" && (frameNow.hasAuthBarrier || frameNow.hasPaymentBarrier))) {
        return {ok:true, actuationStatus:"refused_risk", refusalCode:"RISK_CONTROL_DETECTED",
          frame:frameNow, extractedItems:[], latencyMs:Date.now() - t0};
      }
      const validMore=frame=>frame.docEpoch===cmd.docEpoch && extracted.size>loadedThrough &&
        frame.elements.some(e=>e.elemKey===cmd.targetElemKey && e.surfaceKind==="load_more" &&
          e.exposureState==="exposed" && e.enabled) &&
        !frame.elements.some(e=>e.itemKey && !extracted.has(e.itemKey)) &&
        !frame.hasCaptchaBarrier && !frame.hasAuthBarrier && !frame.hasPaymentBarrier &&
        !frame.hasBlockingModal && !frame.unassessedBlockingGap && !frame.visualLoading &&
        !frame.inflightMutations && frame.scrollY>=frame.maxScrollY-2;
      if(loadingMore && (frameNow.frameRev!==cmd.frameRev+1 || !validMore(frameNow)))
        return {ok:true,actuationStatus:"refused_stale",refusalCode:"LOAD_MORE_WITNESS_LOST",
          frame:frameNow,extractedItems:[],latencyMs:Date.now()-t0};
      if (next) {
        if (!previous || !nextWitness || previous.key!==cmd.targetElemKey ||
            previous.epoch!==cmd.docEpoch || previous.rev!==cmd.frameRev ||
            nextWitness.key!==previous.key || nextWitness.href!==previous.href ||
            nextWitness.epoch!==previous.epoch || nextWitness.rev!==previous.rev+1 ||
            frameNow.elements.some(e=>e.itemKey && !previous.items.has(e.itemKey)) ||
            frameNow.visualLoading || frameNow.inflightMutations>0 || frameNow.scrollY<frameNow.maxScrollY-2 ||
            frameNow.hasAuthBarrier || frameNow.hasPaymentBarrier || frameNow.hasBlockingModal ||
            frameNow.unassessedBlockingGap) {
          return {ok:true,actuationStatus:"refused_stale",refusalCode:"NEXT_PAGE_WITNESS_LOST",
            frame:frameNow,extractedItems:[],latencyMs:Date.now()-t0};
        }
        // Only navigate to the exact href seen in both frames. Never construct a page URL.
        expectedUrl=previous.href;
        await page.goto(expectedUrl,{waitUntil:"domcontentloaded"});
        pageNumber++;
        awaitingResults=true;
        const frame=await observeInPage();
        if(frame.docEpoch!==pageNumber) throw new Error("NEXT_PAGE_NOT_OBSERVED");
        return {ok:true,actuationStatus:"executed",refusalCode:"",domAddedCount:0,
          latencyMs:Date.now()-t0,extractedItems:[],frame};
      }
      if (op === "EXTRACT_VIEWPORT_BATCH") {
        const frame = frameNow;
        const extractedItems = frame.elements
          .filter((e) => e.exposureState === "exposed" && e.surfaceKind === "item" && e.itemKey && (!frame.hasBlockingModal || e.inModal))
          .map((e) => ({ itemKey: e.itemKey, fieldsJson: e.itemFieldsJson }));
        if(goal.goalKind==="page_read") for(const item of extractedItems) {
          remainingChars-=Array.from(JSON.parse(item.fieldsJson).text).length;
          extracted.add(item.itemKey);
        }
        if(more) for(const item of extractedItems) extracted.add(item.itemKey);
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: 0,
          latencyMs: Date.now() - t0,
          extractedItems,
          frame,
        };
      }

      if (op === "MOUSE_CLICK_AT" || op === "MOUSE_HOVER_AT") {
        const liveCheck = await page.evaluate((req) => {
          const st = window.__nnViewportState;
          if (!st || st.docEpoch !== req.docEpoch) return { fresh: false };
          const wr = st.keyToWeak.get(req.targetElemKey);
          const el = wr ? wr.deref() : null;
          if (!el || !el.isConnected) return { fresh: false };
          const tag = el.tagName.toLowerCase();
          if (req.expectedTag && tag !== req.expectedTag) return { fresh: false };
          const inputType = (el.getAttribute("type") || "").toLowerCase();
          const toggleLabel =
            tag === "input" && (inputType === "checkbox" || inputType === "radio")
              ? el.labels?.[0]?.innerText || el.closest("label")?.innerText || el.getAttribute("value") || ""
              : "";
          const label = (
            el.getAttribute("aria-label") ||
            el.getAttribute("placeholder") ||
            el.innerText ||
            el.textContent ||
            toggleLabel ||
            (inputType === "password" || inputType === "checkbox" || inputType === "radio" ? "" : el.value) ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 160);
          if (req.expectedLabel && label !== req.expectedLabel) return { fresh: false };
          const r = el.getBoundingClientRect();
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 800;
          const left = Math.max(0, r.left);
          const top = Math.max(0, r.top);
          const right = Math.min(vw, r.right);
          const bottom = Math.min(vh, r.bottom);
          const cw = right - left;
          const ch = bottom - top;
          if (cw < 4 || ch < 4) return { fresh: false };
          const cx = left + cw * 0.5;
          const cy = top + ch * 0.5;
          const topHit = document.elementsFromPoint(cx, cy)[0];
          if (!el.contains(topHit ?? null)) {
            return { fresh: false };
          }
          const navAnchor = el.closest("a[href]");
          const rawHref = navAnchor ? (navAnchor.getAttribute("href") || "").trim() : "";
          const navTarget = navAnchor ? (navAnchor.getAttribute("target") || "").trim().toLowerCase() : "";
          const willNavigateSameTab = Boolean(
            navAnchor &&
              rawHref &&
              !rawHref.startsWith("#") &&
              !/^javascript:/i.test(rawHref) &&
              !navAnchor.hasAttribute("download") &&
              (!navTarget || navTarget === "_self"),
          );
          return {
            fresh: true,
            left,
            top,
            cw,
            ch,
            hitX: cx,
            hitY: cy,
            domCount: document.getElementsByTagName("*").length,
            willNavigateSameTab,
          };
        }, cmd);

        if (!liveCheck.fresh || (cmd.revealTrigger && !sameRevealTarget(priorElements, frameNow.elements, cmd.targetElemKey))) {
          const frame = await observeInPage();
          return {
            ok: true,
            actuationStatus: "refused_stale",
            refusalCode: "TARGET_STALE_AT_ACTUATION",
            domAddedCount: 0,
            latencyMs: Date.now() - t0,
            extractedItems: [],
            frame,
          };
        }

        const sampledPt = sampleOffCenterHitPoint({
          x: liveCheck.left,
          y: liveCheck.top,
          w: liveCheck.cw,
          h: liveCheck.ch,
        });
        const sampledOk = await page.evaluate(({ x, y, key }) => {
          const node = window.__nnViewportState?.keyToWeak.get(key)?.deref();
          return node?.contains(document.elementsFromPoint(x, y)[0] ?? null) === true;
        }, { x: sampledPt.x, y: sampledPt.y, key: cmd.targetElemKey });
        const targetPt = sampledOk
          ? { x: sampledPt.x, y: sampledPt.y, normX: sampledPt.normX, normY: sampledPt.normY }
          : { x: liveCheck.hitX, y: liveCheck.hitY, normX: 0.5, normY: 0.5 };
        const moveScale = trigger ? 1.0 : timeScale;
        const traj = planFittsTrajectory(
          cursorPos,
          targetPt,
          Math.min(liveCheck.cw, liveCheck.ch),
          trigger ? "FocusedEdge" : pacingProfile,
        );
        for (const pt of traj.points) {
          await page.mouse.move(pt.x, pt.y);
          await sleepMs(Math.max(1, Math.round(pt.dtMs * moveScale)));
        }
        cursorPos = { x: targetPt.x, y: targetPt.y };
        if (op === "MOUSE_CLICK_AT" && cmd.revealTrigger) {
          const hit = await page.evaluate(({x,y,key}) => {
            const node = window.__nnViewportState?.keyToWeak.get(key)?.deref();
            return node?.contains(document.elementFromPoint(x,y)) === true;
          }, {...targetPt,key:cmd.targetElemKey});
          if (!hit)
            return {ok:true,actuationStatus:"refused_stale",refusalCode:"TARGET_STALE_AT_ACTUATION",
              frame:await observeInPage(),extractedItems:[],latencyMs:Date.now()-t0};
        }
        if (op === "MOUSE_CLICK_AT") {
          if (statusTo || loadingMore) {
            const fresh = await observeInPage();
            if(loadingMore && fresh.hasCaptchaBarrier)
              return {ok:true,actuationStatus:"refused_risk",refusalCode:"RISK_CONTROL_DETECTED",
                frame:fresh,extractedItems:[],latencyMs:Date.now()-t0};
            const stillValid = loadingMore ? validMore(fresh) : [frameNow,fresh].every(frame =>
              !frame.hasCaptchaBarrier && !frame.hasAuthBarrier && !frame.hasPaymentBarrier &&
              !hasProof(frame) &&
              frame.edge?.available && frame.edge.binding === boundEdge?.binding &&
              frame.edge.target === cmd.targetElemKey &&
              (trigger ? frame.edge.value==="enabled" : statusTo.names ? Array.isArray(frame.edge.facts) &&
                JSON.stringify(frame.edge.facts) === JSON.stringify(boundEdge.facts) :
                statusTo.removed === true ? frame.edge.removed === true : frame.edge.value === statusTo) &&
              !frame.edge.busy);
            const hit = stillValid && await page.evaluate(({x,y,key}) => {
              const node = window.__nnViewportState?.keyToWeak.get(key)?.deref();
              return node?.contains(document.elementFromPoint(x,y)) === true;
            }, {...targetPt,key:cmd.targetElemKey});
            if(trigger && performance.now()-started>=trigger.timeoutMs)
              return {ok:true,actuationStatus:"refused_stale",refusalCode:"TRIGGER_TIMEOUT",
                frame:fresh,extractedItems:[],latencyMs:Date.now()-t0};
            if (!hit)
              return {ok:true,actuationStatus:"refused_stale",refusalCode:loadingMore?"LOAD_MORE_WITNESS_LOST":"EDGE_EXPIRED",
              frame:fresh,extractedItems:[],latencyMs:Date.now()-t0};
          }
          const submitting = submit && cmd.expectedLabel===submit.expectedValue &&
            frameNow.elements.some(e=>e.exposureState==="exposed" && e.editable &&
              e.targetSlotName===search.slotName && e.currentValue===query);
          if (submitting) {
            // Keep identities only. A URL change must not relabel the old result list.
            await page.evaluate(()=>{
              window.__nnViewportState.beforeSearch=new WeakSet(document.querySelectorAll("main a[href]"));
            });
          }
          pendingChildPages.length = 0;
          beforeClickHref = typeof page.url === "function" ? page.url() : "";
          childDepthBeforeClick = windowStack.length;
          let chooserPromise = null;
          if (cmd.attachmentPath && typeof page.waitForEvent === "function") {
            chooserPromise = page.waitForEvent("filechooser", { timeout: 1200 }).catch(() => null);
          }
          let waitSameTabNav = null;
          if (
            liveCheck.willNavigateSameTab &&
            !cmd.attachmentPath &&
            typeof page.on === "function" &&
            typeof page.off === "function" &&
            typeof page.mainFrame === "function"
          ) {
            const mf = page.mainFrame();
            let navReqSeen = false;
            let frameNavSeen = false;
            let notify = null;
            const onReq = (r) => {
              if (typeof r.isNavigationRequest === "function" && r.isNavigationRequest() && r.frame() === mf) {
                navReqSeen = true;
                notify?.();
              }
            };
            const onFrameNav = (f) => {
              if (f === mf) {
                frameNavSeen = true;
                notify?.();
              }
            };
            page.on("request", onReq);
            page.on("framenavigated", onFrameNav);
            waitSameTabNav = async () => {
              try {
                if (!navReqSeen && !frameNavSeen) {
                  await new Promise((res) => {
                    const t = setTimeout(res, 180);
                    notify = () => {
                      clearTimeout(t);
                      res();
                    };
                  });
                }
                if (navReqSeen && !frameNavSeen) {
                  await new Promise((res) => {
                    const t = setTimeout(res, 8000);
                    notify = () => {
                      if (frameNavSeen) {
                        clearTimeout(t);
                        res();
                      }
                    };
                  });
                }
                if ((navReqSeen || frameNavSeen) && typeof page.waitForLoadState === "function") {
                  await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
                }
              } finally {
                page.off("request", onReq);
                page.off("framenavigated", onFrameNav);
              }
            };
          }
          await page.mouse.down();
          await sleepMs(Math.max(2, Math.round(traj.holdMs * moveScale)));
          await page.mouse.up();
          if (chooserPromise) {
            const chooser = await chooserPromise;
            if (chooser) await chooser.setFiles(cmd.attachmentPath);
          }
          if (waitSameTabNav) {
            await waitSameTabNav();
          }
          if(loadingMore){
            loadedThrough=extracted.size;
            batch++;
            awaitingResults=true;
          }
          if (submitting) submitted=true;
        }
        let uploadedBytes = 0;
        if (op === "MOUSE_CLICK_AT" && cmd.attachmentPath) {
          const fstat = await stat(cmd.attachmentPath).catch(() => null);
          if (fstat?.isFile()) uploadedBytes = fstat.size;
        }
        let optimisticInitialFlip = false;
        if (op === "MOUSE_CLICK_AT" && cmd.sustainedWitness) {
          const midRev = await page.evaluate(() => window.__nnViewportState?.revision ?? 0).catch(() => 0);
          optimisticInitialFlip = midRev > 0;
          await sleepMs(Math.max(25, Math.round(680 * timeScale)));
        }
        if(!loadingMore && !trigger) {
          const visChars = (frameNow.elements || []).reduce(
            (acc, e) => acc + (e.exposureState === "exposed" ? (e.visibleLabel || "").length : 0),
            0,
          );
          const dwellMs = computeCognitiveDwellMs(visChars, 0, pacingProfile, dwellMult);
          await sleepMs(Math.max(4, Math.round(dwellMs * timeScale)));
        }
        await syncActiveWindow();
        if (op === "MOUSE_CLICK_AT" && pendingChildPages.length > 0) {
          const childPage = pendingChildPages.pop();
          while (pendingChildPages.length > 0) {
            await pendingChildPages.pop()?.close?.().catch(() => {});
          }
          if (childPage && !childPage.isClosed()) {
            if (windowStack.length >= 4) {
              await childPage.close().catch(() => {});
              return {
                ok: false,
                errorCode: "CONTEXT_STACK_OVERFLOW",
                message: "ContextStack depth exceeded 4",
              };
            }
            const parentEntry = windowStack[windowStack.length - 1];
            parentEntry.savedScrollX = frameNow.scrollX;
            parentEntry.savedScrollY = frameNow.scrollY;
            await childPage.waitForLoadState("domcontentloaded").catch(() => {});
            const childUrl = typeof childPage.url === "function" ? childPage.url() : "";
            const layerKind = /(oauth|authorize|sso|auth|login)/i.test(childUrl)
              ? "oauth_popup"
              : "child_tab";
            nextDocEpoch += 1;
            windowStack.push({
              page: childPage,
              docEpoch: nextDocEpoch,
              layerKind,
              anchorScrollY: frameNow.scrollY,
              savedScrollX: 0,
              savedScrollY: 0,
            });
            page = childPage;
            pageNumber = nextDocEpoch;
          }
        }
        if (op === "MOUSE_CLICK_AT" && windowStack.length === childDepthBeforeClick) {
          const navigation = await page
            .evaluate(() => ({
              newDocument: !window.__nnViewportState,
              origin: location.origin,
              href: location.href,
            }))
            .catch(() => ({ newDocument: false, origin: "", href: "" }));
          if (cmd.revealTrigger && navigation.newDocument) {
            if (cmd.expectedTag !== "a" || goal.allowRevealNav === false || navigation.origin !== new URL(url).origin)
              throw new Error("REVEAL_NAVIGATION_NOT_ALLOWED");
          }
          const stripHash = (u) => String(u || "").split("#")[0];
          const urlChanged =
            Boolean(beforeClickHref) &&
            Boolean(navigation.href) &&
            stripHash(navigation.href) !== stripHash(beforeClickHref);
          if (navigation.newDocument || urlChanged) {
            sameTabAnchorStack.push({
              scrollX: frameNow.scrollX || 0,
              scrollY: frameNow.scrollY || 0,
            });
            nextDocEpoch += 1;
            pageNumber = nextDocEpoch;
            windowStack[windowStack.length - 1].docEpoch = pageNumber;
            if (!navigation.newDocument) {
              await page
                .evaluate((ep) => {
                  if (window.__nnViewportState) window.__nnViewportState.docEpoch = ep;
                }, pageNumber)
                .catch(() => {});
            }
          }
        }
        const afterDomCount = await page.evaluate(() => document.getElementsByTagName("*").length).catch(() => liveCheck.domCount);
        let frame = await observeInPage();
        if(trigger){
          while(!interrupted(frame) && !hasProof(frame)){
            const remaining=trigger.timeoutMs-(performance.now()-started);
            if(remaining<=0) break;
            frame=await captureFrame(Math.ceil(remaining));
          }
        }
        // Keep the physical click receipt. A late observation cannot satisfy the goal.
        const triggerTimedOut=!!trigger && hasProof(frame) && performance.now()-started>=trigger.timeoutMs;
        if(triggerTimedOut) frame.visibleTexts=[];
        return {
          triggerTimedOut,
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: Math.max(0, afterDomCount - liveCheck.domCount),
          uploadedBytes,
          artifactBytes: 0,
          ...(cmd.sustainedWitness ? { optimisticInitialFlip } : {}),
          latencyMs: Date.now() - t0,
          extractedItems: [],
          kinematics: {
            hitX: targetPt.x,
            hitY: targetPt.y,
            normX: targetPt.normX,
            normY: targetPt.normY,
            plannedMoveMs: traj.plannedMoveMs,
            holdMs: traj.holdMs,
            stepCount: traj.stepCount,
            peakToEndSpeedRatio: traj.peakToEndSpeedRatio,
            pacingProfile: trigger ? "FocusedEdge" : pacingProfile,
          },
          frame,
        };
      }

      if (op === "KEY_TYPE_TEXT") {
        const focusOk = await page.evaluate(() => {
          const a = document.activeElement;
          if (!a) return false;
          const t = a.tagName.toLowerCase();
          return t === "input" || t === "textarea" || a.isContentEditable;
        });
        if (!focusOk) {
          const frame = await observeInPage();
          return {
            ok: true,
            actuationStatus: "refused_gate",
            refusalCode: "FOCUS_NOT_ACTIVE_AT_ACTUATION",
            domAddedCount: 0,
            latencyMs: Date.now() - t0,
            extractedItems: [],
            frame,
          };
        }
        let textToType = String(cmd.textPayload || "");
        const usingVault = isVaultHandle(textToType);
        if (usingVault) {
          const resolved = await vaultCtx.resolveHandle(textToType);
          if (typeof resolved !== "string" || resolved.length === 0) {
            const frame = await observeInPage();
            return {
              ok: true,
              actuationStatus: "refused_gate",
              refusalCode: "VAULT_HANDLE_UNRESOLVED",
              domAddedCount: 0,
              latencyMs: Date.now() - t0,
              extractedItems: [],
              frame,
            };
          }
          textToType = resolved;
        }
        if (cmd.inputMode === "clear_then_type") {
          await page.evaluate(() => {
            const a = document.activeElement;
            if (!a) return;
            if (typeof a.select === "function") {
              a.select();
            } else if (a.isContentEditable) {
              const sel = window.getSelection();
              const range = document.createRange();
              range.selectNodeContents(a);
              sel?.removeAllRanges();
              sel?.addRange(range);
            }
          });
          await page.keyboard.press("Backspace");
          await sleepMs(Math.max(2, Math.round(45 * timeScale)));
        }
        const strokes = planDigraphKeystrokes(textToType, pacingProfile);
        for (const st of strokes) {
          await page.keyboard.type(st.ch);
          await sleepMs(Math.max(1, Math.round(st.delayMs * timeScale)));
        }
        await sleepMs(Math.max(4, Math.round(timing.after * Math.max(timeScale, 0.25))));
        const frame = await observeInPage();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: 0,
          latencyMs: Date.now() - t0,
          extractedItems: [],
          kinematics: usingVault
            ? {
                inputMode: cmd.inputMode || "append_or_fill",
                vaultHandle: cmd.textPayload,
                redacted: true,
                pacingProfile,
              }
            : {
                inputMode: cmd.inputMode || "append_or_fill",
                keystrokeCount: strokes.length,
                pacingProfile,
              },
          frame,
        };
      }

      if (op === "KEY_PRESS_COMBO") {
        await page.keyboard.press(cmd.comboPayload || "Escape");
        await sleepMs(timing.after);
        const frame = await observeInPage();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: 0,
          latencyMs: Date.now() - t0,
          extractedItems: [],
          frame,
        };
      }

      if (op === "WHEEL_SCROLL") {
        const totalDx = Number(cmd.scrollDx || 0);
        const totalDy = Number(cmd.scrollDy ?? (totalDx === 0 ? 480 : 0));
        let containerBefore = null;
        containerBefore = await page.evaluate((key) => {
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 800;
          if (key) {
            const el = window.__nnViewportState?.keyToWeak.get(key)?.deref();
            if (!el || !el.isConnected) return null;
            const r = el.getBoundingClientRect();
            const left = Math.max(0, r.left);
            const top = Math.max(0, r.top);
            const cw = Math.min(vw, r.right) - left;
            const ch = Math.min(vh, r.bottom) - top;
            if (cw < 4 || ch < 4) return null;
            return {
              mode: "elem",
              cx: left + cw * 0.5,
              cy: top + ch * 0.5,
              cw,
              ch,
              scrollLeft: el.scrollLeft,
              scrollTop: el.scrollTop,
            };
          }
          const docEl = document.documentElement;
          const docMax = Math.max(
            docEl ? docEl.scrollHeight : vh,
            document.body ? document.body.scrollHeight : vh,
            vh,
          ) - vh;
          const docHidden = Boolean(
            docEl && getComputedStyle(docEl).overflowY === "hidden" &&
            (!document.body || getComputedStyle(document.body).overflowY === "hidden"),
          );
          if (docMax <= 4 || docHidden) {
            let bestPane = null;
            let bestArea = 0;
            for (const cand of document.querySelectorAll("#page-wrapper, main, [role='main'], article, div, section")) {
              if (cand.scrollHeight <= cand.clientHeight + 8) continue;
              const cs = getComputedStyle(cand);
              if (cs.overflowY !== "auto" && cs.overflowY !== "scroll") continue;
              const rect = cand.getBoundingClientRect();
              const left = Math.max(0, rect.left);
              const top = Math.max(0, rect.top);
              const cw = Math.min(vw, rect.right) - left;
              const ch = Math.min(vh, rect.bottom) - top;
              if (cw < vw * 0.4 || ch < vh * 0.4) continue;
              const area = cw * ch;
              if (area > bestArea) {
                bestArea = area;
                bestPane = { cand, left, top, cw, ch };
              }
            }
            if (bestPane) {
              return {
                mode: "primary_pane",
                cx: bestPane.left + bestPane.cw * 0.5,
                cy: bestPane.top + bestPane.ch * 0.5,
                cw: bestPane.cw,
                ch: bestPane.ch,
                scrollLeft: bestPane.cand.scrollLeft,
                scrollTop: bestPane.cand.scrollTop,
              };
            }
          }
          return {
            mode: "window",
            cx: vw * 0.55,
            cy: vh * 0.5,
            cw: vw * 0.5,
            ch: vh * 0.5,
            scrollLeft: window.scrollX || 0,
            scrollTop: window.scrollY || 0,
          };
        }, cmd.targetElemKey || "");
        if (containerBefore && (cmd.targetElemKey || containerBefore.mode === "primary_pane" || (cursorPos.x < 16 && cursorPos.y < 16))) {
          const hoverTraj = planFittsTrajectory(
            cursorPos,
            { x: containerBefore.cx, y: containerBefore.cy },
            Math.min(containerBefore.cw, containerBefore.ch),
            pacingProfile,
          );
          for (const pt of hoverTraj.points) {
            await page.mouse.move(pt.x, pt.y);
            await sleepMs(Math.max(1, Math.round(pt.dtMs * timeScale)));
          }
          cursorPos = { x: containerBefore.cx, y: containerBefore.cy };
        }
        const pulses = planInertialWheelPulses(totalDx, totalDy, pacingProfile);
        for (const p of pulses) {
          await page.mouse.wheel(p.dx, p.dy);
          await sleepMs(Math.max(1, Math.round(p.dtMs * timeScale)));
        }
        let containerScrollDelta = 0;
        if (containerBefore && (cmd.targetElemKey || containerBefore.mode === "primary_pane")) {
          containerScrollDelta = await page.evaluate(({ key, mode, beforeLeft, beforeTop, dx, dy }) => {
            let el = null;
            if (mode === "elem" && key) {
              el = window.__nnViewportState?.keyToWeak.get(key)?.deref() || null;
            } else if (mode === "primary_pane") {
              const vw = window.innerWidth || 1280;
              const vh = window.innerHeight || 800;
              let bestArea = 0;
              for (const cand of document.querySelectorAll("#page-wrapper, main, [role='main'], article, div, section")) {
                if (cand.scrollHeight <= cand.clientHeight + 8) continue;
                const cs = getComputedStyle(cand);
                if (cs.overflowY !== "auto" && cs.overflowY !== "scroll") continue;
                const rect = cand.getBoundingClientRect();
                const cw = Math.min(vw, rect.right) - Math.max(0, rect.left);
                const ch = Math.min(vh, rect.bottom) - Math.max(0, rect.top);
                if (cw < vw * 0.4 || ch < vh * 0.4) continue;
                if (cw * ch > bestArea) {
                  bestArea = cw * ch;
                  el = cand;
                }
              }
            }
            if (!el || !el.isConnected) return 0;
            let dLeft = el.scrollLeft - beforeLeft;
            let dTop = el.scrollTop - beforeTop;
            if (Math.abs(dLeft) < 0.5 && Math.abs(dTop) < 0.5) {
              const cs = getComputedStyle(el);
              if (Math.abs(dx) > 0.5 && (cs.overflowX === "auto" || cs.overflowX === "scroll")) {
                el.scrollLeft = Math.max(0, Math.min(el.scrollWidth - el.clientWidth, beforeLeft + dx));
              }
              if (Math.abs(dy) > 0.5 && (cs.overflowY === "auto" || cs.overflowY === "scroll")) {
                el.scrollTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, beforeTop + dy));
              }
              dLeft = el.scrollLeft - beforeLeft;
              dTop = el.scrollTop - beforeTop;
            }
            return Math.abs(dTop) >= Math.abs(dLeft) ? dTop : dLeft;
          }, {
            key: cmd.targetElemKey || "",
            mode: containerBefore.mode,
            beforeLeft: containerBefore.scrollLeft,
            beforeTop: containerBefore.scrollTop,
            dx: totalDx,
            dy: totalDy,
          });
        }
        const visChars = (frameNow.elements || []).reduce(
          (acc, e) => acc + (e.exposureState === "exposed" ? (e.visibleLabel || "").length : 0),
          0,
        );
        const dwellMs = computeCognitiveDwellMs(visChars, 0, pacingProfile, dwellMult);
        await sleepMs(Math.max(4, Math.round(dwellMs * timeScale)));
        const frame = await observeInPage();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: 0,
          containerScrollDelta: Number(containerScrollDelta.toFixed(2)),
          latencyMs: Date.now() - t0,
          extractedItems: [],
          kinematics: {
            pulseCount: pulses.length,
            scrollDx: totalDx,
            scrollDy: totalDy,
            pacingProfile,
          },
          frame,
        };
      }

      if (op === "WAIT_VISUAL_SETTLE" && trigger) {
        let frame=frameNow;
        while(frame.edge && frame.edge.binding===boundEdge?.binding && !interrupted(frame) && !hasProof(frame)){
          const elapsed=frame.edge.elapsedMs;
          if(elapsed>=trigger.timeoutMs) break;
          if(elapsed>=trigger.afterMs && frame.edge.available && !frame.edge.busy) break;
          const wake=elapsed<trigger.afterMs ? trigger.afterMs : trigger.timeoutMs;
          frame=await captureFrame(Math.max(1,Math.ceil(wake-elapsed)));
        }
        return {ok:true,actuationStatus:"executed",refusalCode:"",domAddedCount:0,
          latencyMs:Date.now()-t0,extractedItems:[],frame};
      }

      if (op === "WAIT_VISUAL_SETTLE") {
        const deadline = Date.now() + timing.limit;
        while (Date.now() < deadline) {
          const settled = await page.evaluate(() => {
            const loading = Boolean(
              document.querySelector("[aria-busy='true'], [data-loading='true'], .spinner, .loading"),
            );
            const mut = window.__nnViewportState?.inflightMutations || 0;
            return !loading && mut === 0;
          });
          if (settled) break;
          await sleepMs(timing.check);
        }
        const frame = await observeInPage();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: 0,
          latencyMs: Date.now() - t0,
          extractedItems: [],
          frame,
        };
      }

      if (op === "BROWSER_NAV_OP") {
        if (cmd.navKind === "close_child_and_pop" && windowStack.length > 1) {
          const childEntry = windowStack.pop();
          await childEntry.page.close().catch(() => {});
          const parentTop = windowStack[windowStack.length - 1];
          page = parentTop.page;
          pageNumber = parentTop.docEpoch;
          await page
            .evaluate(({ sx, sy }) => window.scrollTo(sx, sy), {
              sx: parentTop.savedScrollX || 0,
              sy: parentTop.savedScrollY || 0,
            })
            .catch(() => {});
        } else {
          await page.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
          nextDocEpoch += 1;
          pageNumber = nextDocEpoch;
          windowStack[windowStack.length - 1].docEpoch = pageNumber;
          const anchorPt = sameTabAnchorStack.pop() || null;
          await page
            .evaluate(
              ({ ep, anchor }) => {
                if (window.__nnViewportState) window.__nnViewportState.docEpoch = ep;
                if (anchor && Math.abs((window.scrollY || 0) - anchor.scrollY) > 2) {
                  window.scrollTo(anchor.scrollX || 0, anchor.scrollY || 0);
                }
              },
              { ep: pageNumber, anchor: anchorPt },
            )
            .catch(() => {});
        }
        const frame = await observeInPage();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: 0,
          latencyMs: Date.now() - t0,
          extractedItems: [],
          frame,
        };
      }

      const frame = await observeInPage();
      return {
        ok: true,
        actuationStatus: "executed",
        refusalCode: "",
        domAddedCount: 0,
        latencyMs: Date.now() - t0,
        extractedItems: [],
        frame,
      };
    },
    async close() {
      await (space.finish?.({ keep: [] }) || space.close?.()).catch(() => {});
    },
  };
}

// ============================================================================
// Mode B: Deterministic HTTP Pure-Viewport Layout Engine (for local HTTP fixtures)
// Uses identical [0, vw] x [0, vh] clipping, 5-point stacking hit-test witness,
// WeakRef live node handles, container card binding, and humanized trajectories.
// ============================================================================
function parseViewportSpecFromHtml(html) {
  const scriptMatch = html.match(
    /<script[^>]*id=["']nn-viewport-spec["'][^>]*>([\s\S]*?)<\/script>/i,
  );
  if (scriptMatch) {
    return JSON.parse(scriptMatch[1]);
  }
  // Fallback lightweight HTML tag parser for standard HTML fixtures without JSON spec
  const vw = 1280;
  const vh = 800;
  const nodes = [];
  let yCursor = 40;
  const tagRe = /<(button|input|div|article|dialog|iframe|canvas)\b([^>]*)>([\s\S]*?)<\/\1>|<input\b([^>]*)\/?>/gi;
  let m;
  let idx = 1;
  while ((m = tagRe.exec(html)) !== null) {
    const tag = (m[1] || "input").toLowerCase();
    const attrsRaw = m[2] || m[4] || "";
    const inner = (m[3] || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const attr = (name) => {
      const am = attrsRaw.match(new RegExp(`${name}=["']([^"']*)["']`, "i"));
      return am ? am[1] : "";
    };
    const x = Number(attr("data-x") || 80);
    const y = Number(attr("data-y") || yCursor);
    const w = Number(attr("data-w") || 220);
    const h = Number(attr("data-h") || 44);
    const z = Number(attr("data-z") || (tag === "dialog" ? 100 : 1));
    if (!attr("data-y")) yCursor += h + 16;
    nodes.push({
      id: attr("id") || `node-${idx++}`,
      tag,
      role: attr("role") || (tag === "input" ? "textbox" : tag === "button" ? "button" : "generic"),
      inputType: attr("type") || (tag === "input" ? "text" : ""),
      surfaceKind: attr("data-surface-kind") || "",
      label: attr("aria-label") || attr("placeholder") || inner,
      ariaExpanded: attr("aria-expanded"), ariaControls: attr("aria-controls"),
      inner, href: attr("href"),
      value: attr("value") || "",
      slotName: attr("data-slot") || attr("name") || "",
      itemKey: attr("data-item-key") || "",
      containerId: attr("data-container-id") || "",
      containerText: attr("data-container-text") || "",
      scrollableAxes: attr("data-scrollable-axes") || "none",
      scrollParentId: attr("data-scroll-parent-id") || "",
      inModal: tag === "dialog" || attr("data-in-modal") === "true",
      isModalBackdrop: tag === "dialog" || attr("data-modal-backdrop") === "true",
      enabled: !/\bdisabled\b/i.test(attrsRaw),
      opacity: Number(attr("data-opacity") || 1),
      x,
      y,
      w,
      h,
      z,
      crossOriginOpaque: tag === "canvas" || attr("data-cross-origin") === "true",
    });
  }
  return { vw, vh, nodes, mutations: [] };
}

async function openHttpViewportEngine(profileId, url, goal, sessionOpts = {}) {
  const vaultCtx = await buildGoalVaultContext(goal);
  let html;
  if (String(url).startsWith("file://")) {
    html = await readFile(fileURLToPath(url), "utf8");
  } else {
    const res = await fetch(url, {
      headers: { "x-nn-isolated-profile": profileId },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} loading ${url}`);
    }
    html = await res.text();
  }
  const spec = parseViewportSpecFromHtml(html);

  const vw = Number(spec.vw || 1280);
  const vh = Number(spec.vh || 800);
  let docEpoch = Number(spec.docEpoch || 1);
  let nextDocEpoch = docEpoch;
  let currentLayerKind = "root_page";
  const parentStack = [];
  let frameRev = 0;
  let scrollX = 0;
  let scrollY = Math.max(0, Number(sessionOpts.initialScrollY || spec.initialScrollY || 0));
  let modalAnchorScrollY = null;
  let lastRootScrollY = scrollY;
  let nextKeySeq = 1;
  let cursorPos = { x: 48, y: 48 };
  let activeNodeObj = null;
  let visualLoadingSteps = Number(spec.visualLoadingSteps || 0);
  const navHistory = [url];
  const sameTabHistory = [];
  const waitEffectsQueue = Array.isArray(spec.waitEffects) ? [...spec.waitEffects] : [];
  const pendingPreActuationReplace = new Set(
    Array.isArray(spec.replaceBeforeFirstClickIds) ? spec.replaceBeforeFirstClickIds : [],
  );

  // Live heap object identity per DOM node so WeakRef tracks real object lifetime & replacement!
  const nodeToKey = new WeakMap();
  const keyToWeak = new Map();
  let liveNodes = [];
  const nonTextMockTypes = ["button", "submit", "reset", "checkbox", "radio", "hidden", "file", "range", "color", "image"];

  const instantiateNode = (raw) => {
    const normTag = String(raw.tag || "button").toLowerCase();
    const normInputType = String(raw.inputType || "").toLowerCase();
    const defaultRole =
      normTag === "textarea" || Boolean(raw.contentEditable) || (normTag === "input" && !nonTextMockTypes.includes(normInputType))
        ? "textbox"
        : normTag === "a"
          ? "link"
          : normTag === "input" && (normInputType === "checkbox" || normInputType === "radio")
            ? normInputType
            : normTag === "button" || (normTag === "input" && ["button", "submit", "reset"].includes(normInputType))
              ? "button"
              : "generic";
    const obj = {
      id: String(raw.id || `n-${nextKeySeq}`),
      connected: true,
      tag: normTag,
      role: String(raw.role || defaultRole),
      inputType: normInputType,
      contentEditable: Boolean(raw.contentEditable),
      surfaceKind: String(raw.surfaceKind || ""),
      visibleLabel: String(raw.label ?? raw.visibleLabel ?? ""),
      ariaExpanded: ({true:true,false:false})[raw.ariaExpanded] ?? null,
      ariaControls: raw.ariaControls || "", inner: raw.inner || "", href: raw.href,
      currentValue: String(raw.value ?? raw.currentValue ?? ""),
      targetSlotName: String(raw.slotName ?? raw.targetSlotName ?? ""),
      itemKey: String(raw.itemKey || ""),
      itemFields: raw.itemFields || null,
      containerId: String(raw.containerId || ""),
      containerText: String(raw.containerText || ""),
      scrollableAxes: String(raw.scrollableAxes || "none").toLowerCase(),
      innerScrollX: Number(raw.innerScrollX || 0),
      innerScrollY: Number(raw.innerScrollY || 0),
      maxInnerScrollX: Number(
        raw.maxInnerScrollX ?? (String(raw.scrollableAxes || "").toLowerCase().includes("x") ? 640 : 0),
      ),
      maxInnerScrollY: Number(
        raw.maxInnerScrollY ?? (String(raw.scrollableAxes || "").toLowerCase().includes("y") ? 640 : 0),
      ),
      scrollParentId: String(raw.scrollParentId || ""),
      inModal: Boolean(raw.inModal),
      isModalBackdrop: Boolean(raw.isModalBackdrop),
      isValidationError: Boolean(raw.isValidationError),
      ariaInvalid: Boolean(raw.ariaInvalid),
      isErrorAlert: Boolean(raw.isErrorAlert),
      streamActive: Boolean(raw.streamActive),
      streamRole: Boolean(raw.streamRole || raw.streamActive || raw.progressValue !== undefined),
      progressValue: Number(raw.progressValue || 0),
      enabled: raw.enabled !== false,
      opacity: raw.opacity === undefined ? 1.0 : Number(raw.opacity),
      // Document-space coordinates (scrollY is subtracted to obtain viewport-space rect!)
      fixed: Boolean(raw.fixed || raw.inModal || raw.isModalBackdrop),
      x: Number(raw.x ?? 80),
      y: Number(raw.y ?? 80),
      w: Number(raw.w ?? 180),
      h: Number(raw.h ?? 42),
      z: Number(raw.z ?? (raw.inModal || raw.isModalBackdrop ? (raw.isModalBackdrop ? 50 : 58) : raw.scrollParentId ? 2 : 1)),
      crossOriginOpaque: Boolean(raw.crossOriginOpaque),
      onClickEffect: raw.onClickEffect || null,
      onHoverEffect: raw.onHoverEffect || null,
      onScrollEffect: raw.onScrollEffect || null,
      onTypeEffect: raw.onTypeEffect || null,
      onUploadEffect: raw.onUploadEffect || null,
    };
    const key = `el-${nextKeySeq++}`;
    nodeToKey.set(obj, key);
    keyToWeak.set(key, new WeakRef(obj));
    return obj;
  };

  for (const raw of Array.isArray(spec.nodes) ? spec.nodes : []) {
    liveNodes.push(instantiateNode(raw));
  }

  let extraVisibleTexts = Array.isArray(spec.visibleTexts) ? [...spec.visibleTexts] : [];

  const viewportRectOf = (n) => {
    let rx = n.x - (n.fixed ? 0 : scrollX);
    let ry = n.y - (n.fixed ? 0 : scrollY);
    let rw = n.w;
    let rh = n.h;
    if (n.scrollParentId) {
      const parent = liveNodes.find((p) => p.connected && p.id === n.scrollParentId);
      if (!parent) return { x: -9999, y: -9999, w: 0, h: 0 };
      const pr = viewportRectOf(parent);
      const cx = rx - parent.innerScrollX;
      const cy = ry - parent.innerScrollY;
      const left = Math.max(pr.x, cx);
      const top = Math.max(pr.y, cy);
      const right = Math.min(pr.x + pr.w, cx + rw);
      const bottom = Math.min(pr.y + pr.h, cy + rh);
      if (right - left < 4 || bottom - top < 4) {
        return { x: -9999, y: -9999, w: 0, h: 0 };
      }
      rx = left;
      ry = top;
      rw = right - left;
      rh = bottom - top;
    }
    return { x: rx, y: ry, w: rw, h: rh };
  };

  const maxScrollYOf = () => {
    let maxBottom = vh;
    for (const n of liveNodes) {
      if (!n.connected || n.fixed || n.scrollParentId) continue;
      maxBottom = Math.max(maxBottom, n.y + n.h + 40);
    }
    return Math.max(0, maxBottom - vh);
  };
  if (scrollY > 0) {
    scrollY = Math.min(scrollY, maxScrollYOf());
  }

  const topHitAtPoint = (px, py) => {
    let winner = null;
    for (const n of liveNodes) {
      if (!n.connected || n.opacity <= 0.05) continue;
      const r = viewportRectOf(n);
      if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) {
        if (!winner || n.z >= winner.z) {
          winner = n;
        }
      }
    }
    return winner;
  };

  let lastElements;
  const observeViewport = () => {
    frameRev += 1;
    const maxScrollY = maxScrollYOf();
    const hasBlockingModal = liveNodes.some(
      (n) => n.connected && n.isModalBackdrop && n.opacity > 0.05,
    );
    if (parentStack.length === 0) {
      if (hasBlockingModal) {
        if (modalAnchorScrollY === null) modalAnchorScrollY = lastRootScrollY;
      } else {
        lastRootScrollY = scrollY;
      }
    }
    const cardKeyByContainerId = new Map();
    const cardTextByContainerId = new Map();
    for (const n of liveNodes) {
      if (!n.connected) continue;
      if (n.itemKey && n.itemKey.startsWith("card:") && (n.containerId || n.id)) {
        const cid = n.containerId || n.id;
        cardKeyByContainerId.set(cid, n.itemKey);
        cardTextByContainerId.set(
          cid,
          `${n.containerText || ""} ${n.visibleLabel || ""} ${n.itemFields ? JSON.stringify(n.itemFields) : ""}`,
        );
      }
    }

    const unassessedRegions = [];
    let unassessedBlockingGap = false;
    const elements = [];
    const visibleTexts = [...extraVisibleTexts];
    const modalTexts=[];
    let hasAuthBarrier = false;
    let hasCaptchaBarrier = false;
    let hasPaymentBarrier = false;
    let validationErrorCount = 0;
    let hasErrorAlert = false;
    let streamActive = false;
    let streamProgress = 0;

    const containerKeyById = new Map();
    for (const n of liveNodes) {
      if (n.connected && n.containerId && !containerKeyById.has(n.containerId)) {
        containerKeyById.set(n.containerId, `card-${n.containerId}`);
      }
    }

    for (const n of liveNodes) {
      if (!n.connected || n.opacity <= 0.05) continue;
      if (n.streamRole || n.streamActive || n.progressValue > 0) {
        if (n.streamActive) streamActive = true;
        streamProgress +=
          Math.max(0, Math.round(n.progressValue || 0)) +
          String(n.visibleLabel || n.currentValue || "").trim().length;
      }
      const vRect = viewportRectOf(n);
      // Strict Layer-1 viewport clipping: off-viewport nodes never enter current-frame elements!
      const clipped = computeClippedRect(vRect, vw, vh);
      if (!clipped) continue;

      if (n.crossOriginOpaque) {
        unassessedRegions.push({ kind: n.tag, reason: "opaque_embedded_surface" });
        if (clipped.w * clipped.h > vw * vh * 0.45) {
          unassessedBlockingGap = true;
        }
        continue;
      }

      if (n.isModalBackdrop && !n.visibleLabel) {
        continue;
      }

      const pts = fiveSamplePoints(clipped);
      let witness = null;
      for (const pt of pts) {
        const top = topHitAtPoint(pt.x, pt.y);
        if (top === n) {
          witness = pt;
          break;
        }
      }
      const exposureState = witness ? "exposed" : "occluded";

      const editable =
        (n.tag === "input" && !nonTextMockTypes.includes(n.inputType)) ||
        n.tag === "textarea" ||
        n.contentEditable;
      let surfaceKind = n.surfaceKind;
      if (!surfaceKind) {
        if (n.itemKey) surfaceKind = "item";
        else if (editable) surfaceKind = "input";
        else if (n.inModal && /(?:close|dismiss|cancel|got it|accept(?:\s+(?:all|cookies?))?|agree|allow|ok|关闭|跳过|取消|同意|接受|全部接受|确定|×)/i.test(n.visibleLabel)) {
          surfaceKind = "dismiss";
        } else if (/(pay now|confirm payment|立即支付|确认付款)/i.test(n.visibleLabel)) {
          surfaceKind = "payment";
        } else if (n.inputType === "password" || /(captcha|验证码|扫码登录)/i.test(n.visibleLabel)) {
          surfaceKind = "auth";
        } else if (["button", "a", "select"].includes(n.tag) || ["button", "link", "menuitem_trigger", "checkbox", "radio", "switch"].includes(n.role)) {
          surfaceKind = "control";
        } else {
          surfaceKind = "content";
        }
      }

      const safeVisibleLabel = vaultCtx.containsAnySecret(n.visibleLabel) ? "" : n.visibleLabel;
      const safeCurrentValue = editable
        ? vaultCtx.sanitizeObservedValue(n.currentValue, n.inputType, n.targetSlotName)
        : n.currentValue;

      if (exposureState === "exposed") {
        if (surfaceKind === "payment") hasPaymentBarrier = true;
        if (surfaceKind === "auth" || n.inputType === "password") hasAuthBarrier = true;
        if (riskPrompt.test(safeVisibleLabel.trim()) || /(captcha|验证码)/i.test(safeVisibleLabel)) hasCaptchaBarrier = true;
        if (n.isValidationError || n.ariaInvalid) validationErrorCount += 1;
        if (n.isErrorAlert || (n.role === "alert" && !n.isValidationError)) hasErrorAlert = true;
        if (safeVisibleLabel) visibleTexts.push(safeVisibleLabel);
        if (n.inModal && safeVisibleLabel) modalTexts.push(safeVisibleLabel);
      }

      const elemKey = nodeToKey.get(n);
      const focused = activeNodeObj === n && n.connected;
      const containerElemKey = n.containerId ? containerKeyById.get(n.containerId) || "" : "";
      let containerMatchState = n.containerId
        ? classifyContainerMatch(n.containerText, goal)
        : "none";
      let effTargetSlotName = n.targetSlotName;
      let effItemKey = n.itemKey;
      const nodeDescriptor = {
        visibleLabel: safeVisibleLabel,
        editable,
        targetSlotName: effTargetSlotName,
      };
      let goalMatchScore = scoreGoalMatch(nodeDescriptor, goal);

      if (goal?.goalKind === "feed_cruise") {
        const cs = goal.cruiseSpec || {};
        const commentsTop = Number(cs.commentsTop ?? 5);
        const filterTokens = String(cs.filter || "").toLowerCase().split(/\s+/).filter(Boolean);
        const inDetailNow = n.inModal || parentStack.length > 0;
        if (commentsTop === 0 && effItemKey.startsWith("comment:")) {
          effItemKey = "";
          if (surfaceKind === "item") surfaceKind = "content";
        }
        if (!inDetailNow && !editable) {
          if (!effTargetSlotName && surfaceKind === "control" && n.containerId && cardKeyByContainerId.has(n.containerId)) {
            effTargetSlotName = `drill:${cardKeyByContainerId.get(n.containerId)}`;
          }
          if (effTargetSlotName.startsWith("drill:card:")) {
            const boundCid = n.containerId || effTargetSlotName.slice("drill:card:".length);
            const hay = `${n.containerText || ""} ${cardTextByContainerId.get(boundCid) || ""} ${safeVisibleLabel}`.toLowerCase();
            if (filterTokens.length === 0) {
              containerMatchState = "confirmed";
              goalMatchScore = Math.max(goalMatchScore, 0.80);
            } else if (filterTokens.every((tk) => hay.includes(tk))) {
              containerMatchState = "confirmed";
              goalMatchScore = Math.max(goalMatchScore, Math.min(0.98, 0.86 + 0.04 * filterTokens.length));
            } else {
              containerMatchState = "excluded";
              goalMatchScore = 0.05;
            }
          }
        } else if (inDetailNow && !editable) {
          if (
            effTargetSlotName === "carousel_next" ||
            (surfaceKind === "control" && /^(next( slide| image| photo)?|›|»|>|下一张)$/i.test(safeVisibleLabel.trim()))
          ) {
            effTargetSlotName = "carousel_next";
            surfaceKind = "control";
            goalMatchScore = Math.max(goalMatchScore, 0.92);
          }
        }
      }

      const itemFieldsJson = effItemKey
        ? JSON.stringify(n.itemFields || { key: effItemKey, label: safeVisibleLabel })
        : "{}";

      elements.push({
        elemKey,
        containerElemKey,
        containerMatchState,
        tag: n.tag,
        role: n.role,
        inputType: n.inputType,
        surfaceKind,
        exposureState,
        enabled: n.enabled,
        editable,
        focused,
        inModal: n.inModal,
        clippedX: Number(clipped.x.toFixed(2)),
        clippedY: Number(clipped.y.toFixed(2)),
        clippedW: Number(clipped.w.toFixed(2)),
        clippedH: Number(clipped.h.toFixed(2)),
        hitX: Number((witness ? witness.x : clipped.x + clipped.w * 0.5).toFixed(2)),
        hitY: Number((witness ? witness.y : clipped.y + clipped.h * 0.5).toFixed(2)),
        effectiveOpacity: Number(n.opacity.toFixed(3)),
        visibleLabel: safeVisibleLabel,
        ariaExpanded: n.ariaExpanded, ariaControls: n.ariaControls,
        scrollableAxes: (() => {
          const ax = n.scrollableAxes || "none";
          const hasX = ax.includes("x") && n.innerScrollX < n.maxInnerScrollX - 2;
          const hasY = ax.includes("y") && n.innerScrollY < n.maxInnerScrollY - 2;
          return hasX && hasY ? "xy" : hasX ? "x" : hasY ? "y" : "none";
        })(),
        domObservation: false, revealWord: revealWord.test(safeVisibleLabel),
        riskText: riskText.test(`${safeVisibleLabel} ${vaultCtx.containsAnySecret(n.inner) ? "" : n.inner}`),
        allowRevealNav: goal.allowRevealNav !== false,
        sameOrigin: n.tag === "a" && Boolean(n.href) && new URL(n.href,url).origin === new URL(url).origin,
        riskPath: n.tag === "a" && riskPath.test(n.href),
        currentValue: safeCurrentValue,
        targetSlotName: effTargetSlotName,
        goalMatchScore,
        itemKey: effItemKey,
        itemFieldsJson,
      });
    }

    const activeElemKey =
      activeNodeObj && activeNodeObj.connected ? nodeToKey.get(activeNodeObj) || "" : "";
    const activeEditable = Boolean(
      activeNodeObj &&
        activeNodeObj.connected &&
        ((activeNodeObj.tag === "input" &&
          !["button", "submit", "checkbox", "radio", "hidden"].includes(activeNodeObj.inputType)) ||
          activeNodeObj.tag === "textarea" ||
          activeNodeObj.contentEditable),
    );

    const stackDepth = parentStack.length + 1;
    const surfaceLayerKind =
      stackDepth > 1
        ? currentLayerKind
        : hasBlockingModal
          ? "modal_drawer"
          : "root_page";
    const anchorScrollY =
      stackDepth > 1
        ? Number(parentStack[parentStack.length - 1].scrollY || 0)
        : hasBlockingModal && modalAnchorScrollY !== null
          ? Number(modalAnchorScrollY)
          : 0;
    const filteredVisibleTexts = visibleTexts.filter((t) => !vaultCtx.containsAnySecret(t));
    const filteredModalTexts = modalTexts.filter((t) => !vaultCtx.containsAnySecret(t));

    lastElements = elements;
    return {
      docEpoch,
      frameRev,
      vw,
      vh,
      scrollX,
      scrollY,
      maxScrollY,
      stackDepth,
      surfaceLayerKind,
      anchorScrollY,
      activeElemKey,
      activeEditable,
      hasBlockingModal,
      hasAuthBarrier,
      hasCaptchaBarrier,
      hasPaymentBarrier,
      visualLoading: visualLoadingSteps > 0,
      inflightMutations: visualLoadingSteps > 0 ? 1 : 0,
      unassessedBlockingGap,
      unassessedRegions,
      visibleTexts: filteredVisibleTexts,
      modalTexts: filteredModalTexts,
      validationErrorCount,
      hasErrorAlert,
      streamActive,
      streamProgress,
      elements,
    };
  };

  const applyEffect = (eff) => {
    let added = 0;
    if (!eff) return added;
    if (eff.closeModal) {
      for (const n of liveNodes) {
        if (n.inModal || n.isModalBackdrop) {
          n.connected = false;
        }
      }
      if (parentStack.length === 0 && modalAnchorScrollY !== null) {
        scrollY = modalAnchorScrollY;
        modalAnchorScrollY = null;
      }
    }
    if (Array.isArray(eff.removeIds)) {
      for (const rid of eff.removeIds) {
        for (const n of liveNodes) {
          if (n.id === rid) n.connected = false;
        }
      }
    }
    if (Array.isArray(eff.removeTexts)) {
      const drop = new Set(eff.removeTexts.map((t) => String(t)));
      extraVisibleTexts = extraVisibleTexts.filter((t) => !drop.has(t));
    }
    if (Array.isArray(eff.updateNodes)) {
      for (const patch of eff.updateNodes) {
        for (const n of liveNodes) {
          if (n.connected && n.id === patch.id) {
            if (patch.enabled !== undefined) n.enabled = Boolean(patch.enabled);
            if (patch.label !== undefined) n.visibleLabel = String(patch.label);
            if (patch.visibleLabel !== undefined) n.visibleLabel = String(patch.visibleLabel);
            if (patch.ariaExpanded !== undefined) {
              n.ariaExpanded = patch.ariaExpanded === null ? null : Boolean(patch.ariaExpanded);
            }
            if (patch.ariaInvalid !== undefined) n.ariaInvalid = Boolean(patch.ariaInvalid);
            if (patch.isValidationError !== undefined) n.isValidationError = Boolean(patch.isValidationError);
            if (patch.isErrorAlert !== undefined) n.isErrorAlert = Boolean(patch.isErrorAlert);
            if (patch.streamActive !== undefined) {
              n.streamActive = Boolean(patch.streamActive);
              if (n.streamActive) n.streamRole = true;
            }
            if (patch.progressValue !== undefined) {
              n.progressValue = Number(patch.progressValue || 0);
              n.streamRole = true;
            }
            if (patch.value !== undefined) n.currentValue = String(patch.value);
            if (patch.onClickEffect !== undefined) n.onClickEffect = patch.onClickEffect;
            added += 1;
          }
        }
      }
    }
    if (Array.isArray(eff.addTexts)) {
      for (const t of eff.addTexts) {
        extraVisibleTexts.push(String(t));
        added += 1;
      }
    }
    if (Array.isArray(eff.addNodes)) {
      for (const raw of eff.addNodes) {
        liveNodes.push(instantiateNode(raw));
        added += 1;
      }
    }
    if (eff.navigateEpoch) {
      nextDocEpoch += 1;
      docEpoch = nextDocEpoch;
    }
    return added;
  };

  const popChildWindow = (parentEffect = null) => {
    if (parentStack.length === 0) return 0;
    const parent = parentStack.pop();
    docEpoch = parent.docEpoch;
    liveNodes = parent.liveNodes;
    extraVisibleTexts = parent.extraVisibleTexts;
    scrollX = parent.scrollX;
    scrollY = parent.scrollY;
    activeNodeObj = parent.activeNodeObj;
    currentLayerKind = parent.layerKind;
    return parentEffect ? applyEffect(parentEffect) : 0;
  };

  const isLocalOrMock = isLocalOrMockRuntime(url);
  return {
    mode: "http-viewport-engine",
    observe: async () => observeViewport(),
    async actuate(cmd) {
      const t0 = Date.now();
      const op = cmd.op;
      const pacingProfile = cmd.pacingProfile || "SkimCruise";
      const dwellMult = Number(cmd.dwellMultiplier || 1.0);
      const timeScale = resolveTimeScale(cmd.kinematicsMode || "auto", isLocalOrMock);

      if (op === "EXTRACT_VIEWPORT_BATCH") {
        const frame = observeViewport();
        const extractedItems = frame.elements
          .filter((e) => e.exposureState === "exposed" && e.surfaceKind === "item" && e.itemKey && (!frame.hasBlockingModal || e.inModal))
          .map((e) => ({ itemKey: e.itemKey, fieldsJson: e.itemFieldsJson }));
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: 0,
          latencyMs: Date.now() - t0,
          extractedItems,
          frame,
        };
      }

      if (op === "MOUSE_CLICK_AT" || op === "MOUSE_HOVER_AT") {
        // Simulate SPA asynchronous same-coordinate DOM replacement occurring between OBSERVE and ACTUATE
        const preWr = keyToWeak.get(cmd.targetElemKey);
        const preNode = preWr ? preWr.deref() : null;
        if (preNode && preNode.connected && pendingPreActuationReplace.has(preNode.id)) {
          pendingPreActuationReplace.delete(preNode.id);
          preNode.connected = false;
          const replacement = instantiateNode({
            id: `${preNode.id}-replaced`,
            tag: preNode.tag,
            role: preNode.role,
            surfaceKind: preNode.surfaceKind,
            label: preNode.visibleLabel,
            containerId: preNode.containerId,
            containerText: preNode.containerText,
            x: preNode.x,
            y: preNode.y,
            w: preNode.w,
            h: preNode.h,
            z: preNode.z,
            onClickEffect: preNode.onClickEffect,
          });
          liveNodes.push(replacement);
        }

        // Pre-actuation live target freshness verification: docEpoch + WeakRef connectedness + signature + foreground hit
        if (cmd.docEpoch !== docEpoch) {
          return {
            ok: true,
            actuationStatus: "refused_stale",
            refusalCode: "TARGET_STALE_AT_ACTUATION",
            domAddedCount: 0,
            latencyMs: Date.now() - t0,
            extractedItems: [],
            frame: observeViewport(),
          };
        }
        const wr = keyToWeak.get(cmd.targetElemKey);
        const target = wr ? wr.deref() : null;
        if (
          !target ||
          !target.connected ||
          (cmd.revealTrigger && !sameRevealTarget(lastElements, observeViewport().elements, cmd.targetElemKey)) ||
          (cmd.expectedTag && target.tag !== cmd.expectedTag) ||
          (cmd.expectedLabel && target.visibleLabel !== cmd.expectedLabel)
        ) {
          return {
            ok: true,
            actuationStatus: "refused_stale",
            refusalCode: "TARGET_STALE_AT_ACTUATION",
            domAddedCount: 0,
            latencyMs: Date.now() - t0,
            extractedItems: [],
            frame: observeViewport(),
          };
        }

        const clipped = computeClippedRect(viewportRectOf(target), vw, vh);
        if (!clipped) {
          return {
            ok: true,
            actuationStatus: "refused_stale",
            refusalCode: "TARGET_STALE_AT_ACTUATION",
            domAddedCount: 0,
            latencyMs: Date.now() - t0,
            extractedItems: [],
            frame: observeViewport(),
          };
        }
        const sampledPt = sampleOffCenterHitPoint(clipped);
        let hitPt = sampledPt;
        if (topHitAtPoint(hitPt.x, hitPt.y) !== target) {
          const centerPt = {
            x: Number((clipped.x + clipped.w * 0.5).toFixed(2)),
            y: Number((clipped.y + clipped.h * 0.5).toFixed(2)),
            normX: 0.5,
            normY: 0.5,
          };
          if (topHitAtPoint(centerPt.x, centerPt.y) === target) {
            hitPt = centerPt;
          } else {
            const fallback = fiveSamplePoints(clipped).find((pt) => topHitAtPoint(pt.x, pt.y) === target);
            if (!fallback) {
              return {
                ok: true,
                actuationStatus: "refused_stale",
                refusalCode: "TARGET_STALE_AT_ACTUATION",
                domAddedCount: 0,
                latencyMs: Date.now() - t0,
                extractedItems: [],
                frame: observeViewport(),
              };
            }
            hitPt = {
              x: Number(fallback.x.toFixed(2)),
              y: Number(fallback.y.toFixed(2)),
              normX: Number(((fallback.x - clipped.x) / clipped.w).toFixed(4)),
              normY: Number(((fallback.y - clipped.y) / clipped.h).toFixed(4)),
            };
          }
        }

        // Humanized Fitts's Law + Minimum-Jerk trajectory move
        const traj = planFittsTrajectory(
          cursorPos,
          hitPt,
          Math.min(clipped.w, clipped.h),
          pacingProfile,
        );
        for (const pt of traj.points) {
          cursorPos = { x: pt.x, y: pt.y };
          const stepSleep = Math.round(pt.dtMs * timeScale);
          if (stepSleep > 0) await sleepMs(stepSleep);
        }
        const holdSleep = Math.round(traj.holdMs * timeScale);
        if (holdSleep > 0) await sleepMs(holdSleep);

        let domAddedCount = 0;
        let uploadedBytes = 0;
        let artifactBytes = 0;
        let optimisticInitialFlip = false;
        if (op === "MOUSE_HOVER_AT") {
          domAddedCount += applyEffect(target.onHoverEffect);
        } else {
          if (
            (target.tag === "input" && !nonTextMockTypes.includes(target.inputType)) ||
            target.tag === "textarea" ||
            target.contentEditable
          ) {
            activeNodeObj = target;
          } else {
            activeNodeObj = null;
          }
          if (target.inModal && /(?:close|dismiss|cancel|got it|accept(?:\s+(?:all|cookies?))?|agree|allow|ok|关闭|跳过|取消|同意|接受|全部接受|确定|×)/i.test(target.visibleLabel)) {
            for (const n of liveNodes) {
              if (n.inModal || n.isModalBackdrop) n.connected = false;
            }
          }
          if (cmd.attachmentPath) {
            const fstat = await stat(cmd.attachmentPath).catch(() => null);
            if (fstat?.isFile() && fstat.size > 0) {
              uploadedBytes = fstat.size;
              if (target.onUploadEffect) {
                domAddedCount += applyEffect(target.onUploadEffect);
              }
            }
          }
          const clickEff = target.onClickEffect;
          if (clickEff?.openChildWindow) {
            if (parentStack.length + 1 >= 4) {
              return {
                ok: false,
                errorCode: "CONTEXT_STACK_OVERFLOW",
                message: "ContextStack depth exceeded 4",
              };
            }
            if (clickEff.parentBeforeOpenEffect) {
              domAddedCount += applyEffect(clickEff.parentBeforeOpenEffect);
            }
            parentStack.push({
              docEpoch,
              liveNodes,
              extraVisibleTexts,
              scrollX,
              scrollY,
              activeNodeObj,
              layerKind: currentLayerKind,
            });
            const childSpec = clickEff.openChildWindow;
            nextDocEpoch += 1;
            docEpoch = nextDocEpoch;
            currentLayerKind =
              childSpec.layerKind === "oauth_popup" ? "oauth_popup" : "child_tab";
            scrollX = 0;
            scrollY = 0;
            activeNodeObj = null;
            liveNodes = (Array.isArray(childSpec.nodes) ? childSpec.nodes : []).map(
              instantiateNode,
            );
            extraVisibleTexts = Array.isArray(childSpec.visibleTexts)
              ? [...childSpec.visibleTexts]
              : [];
            domAddedCount += liveNodes.length;
          } else if (clickEff?.closeChildWindow && parentStack.length > 0) {
            domAddedCount += popChildWindow(clickEff.parentEffect || null);
          } else if (clickEff?.openSameTabPage) {
            sameTabHistory.push({
              liveNodes,
              extraVisibleTexts: [...extraVisibleTexts],
              scrollX,
              scrollY,
              activeNodeObj,
            });
            const pageSpec = clickEff.openSameTabPage;
            navHistory.push(String(pageSpec.url || `${url}#detail-${nextDocEpoch + 1}`));
            nextDocEpoch += 1;
            docEpoch = nextDocEpoch;
            scrollX = 0;
            scrollY = 0;
            activeNodeObj = null;
            liveNodes = (Array.isArray(pageSpec.nodes) ? pageSpec.nodes : []).map(instantiateNode);
            extraVisibleTexts = Array.isArray(pageSpec.visibleTexts) ? [...pageSpec.visibleTexts] : [];
            domAddedCount += liveNodes.length;
          } else {
            domAddedCount += applyEffect(clickEff);
          }
          if (clickEff?.downloadArtifact) {
            const contentStr = String(clickEff.downloadArtifact.content ?? "");
            artifactBytes = Buffer.byteLength(contentStr, "utf8");
            if (clickEff.downloadArtifact.savePath && artifactBytes > 0) {
              await writeFile(clickEff.downloadArtifact.savePath, contentStr, "utf8");
            }
          } else if (typeof clickEff?.copyText === "string") {
            artifactBytes = Buffer.byteLength(clickEff.copyText, "utf8");
          }
          if (cmd.sustainedWitness) {
            optimisticInitialFlip = domAddedCount > 0 || Boolean(clickEff);
            const settleWaitMs = Math.max(12, Math.round(680 * timeScale));
            await sleepMs(settleWaitMs);
            if (clickEff?.optimisticRollbackEffect) {
              applyEffect(clickEff.optimisticRollbackEffect);
            }
          }
          const clickRecord = {
            op,
            profileId,
            nodeId: target.id,
            label: target.visibleLabel,
            containerId: target.containerId,
            hitX: hitPt.x,
            hitY: hitPt.y,
            normX: hitPt.normX,
            normY: hitPt.normY,
            trajectoryPoints: traj.points.length,
            plannedMoveMs: traj.plannedMoveMs,
            holdMs: traj.holdMs,
            peakToEndSpeedRatio: traj.peakToEndSpeedRatio,
            pacingProfile,
            uploadedBytes,
            artifactBytes,
          };
          if (spec.actionLogPath) {
            await appendFile(spec.actionLogPath, JSON.stringify(clickRecord) + "\n", "utf8");
          }
          if (spec.kinematicsLogPath) {
            await appendFile(spec.kinematicsLogPath, JSON.stringify(clickRecord) + "\n", "utf8");
          }
          if (spec.actionWebhookPath) {
            const cbUrl = new URL(spec.actionWebhookPath, url).toString();
            await fetch(cbUrl, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(clickRecord),
            }).catch(() => {});
          }
        }

        const dwellMs = computeCognitiveDwellMs(64, 0, pacingProfile, dwellMult);
        const dwellSleep = Math.round(dwellMs * timeScale);
        if (dwellSleep > 0) await sleepMs(dwellSleep);

        const frame = observeViewport();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount,
          uploadedBytes,
          artifactBytes,
          ...(cmd.sustainedWitness ? { optimisticInitialFlip } : {}),
          latencyMs: Date.now() - t0,
          extractedItems: [],
          kinematics: {
            hitX: hitPt.x,
            hitY: hitPt.y,
            normX: hitPt.normX,
            normY: hitPt.normY,
            plannedMoveMs: traj.plannedMoveMs,
            holdMs: traj.holdMs,
            stepCount: traj.points.length,
            peakToEndSpeedRatio: traj.peakToEndSpeedRatio,
            pacingProfile,
          },
          frame,
        };
      }

      if (op === "KEY_TYPE_TEXT") {
        const editable = Boolean(
          activeNodeObj &&
            activeNodeObj.connected &&
            ((activeNodeObj.tag === "input" &&
              !nonTextMockTypes.includes(activeNodeObj.inputType)) ||
              activeNodeObj.tag === "textarea" ||
              activeNodeObj.contentEditable),
        );
        if (!editable) {
          return {
            ok: true,
            actuationStatus: "refused_gate",
            refusalCode: "FOCUS_NOT_ACTIVE_AT_ACTUATION",
            domAddedCount: 0,
            latencyMs: Date.now() - t0,
            extractedItems: [],
            frame: observeViewport(),
          };
        }
        let textToType = String(cmd.textPayload || "");
        const usingVault = isVaultHandle(textToType);
        if (usingVault) {
          const resolved = await vaultCtx.resolveHandle(textToType);
          if (typeof resolved !== "string" || resolved.length === 0) {
            return {
              ok: true,
              actuationStatus: "refused_gate",
              refusalCode: "VAULT_HANDLE_UNRESOLVED",
              domAddedCount: 0,
              latencyMs: Date.now() - t0,
              extractedItems: [],
              frame: observeViewport(),
            };
          }
          textToType = resolved;
        }
        // Respect explicit inputMode: clear dirty pre-filled text only on clear_then_type
        if (cmd.inputMode === "clear_then_type") {
          activeNodeObj.currentValue = "";
        }
        const strokes = planDigraphKeystrokes(textToType, pacingProfile);
        for (const st of strokes) {
          activeNodeObj.currentValue += st.ch;
          const stSleep = Math.round(st.delayMs * timeScale);
          if (stSleep > 0) await sleepMs(stSleep);
        }
        let typeEffectDelta = 0;
        if (activeNodeObj.onTypeEffect) {
          const teList = Array.isArray(activeNodeObj.onTypeEffect)
            ? activeNodeObj.onTypeEffect
            : [activeNodeObj.onTypeEffect];
          for (const te of teList) {
            if (te && (te.whenValue === undefined || String(te.whenValue) === activeNodeObj.currentValue)) {
              typeEffectDelta += applyEffect(te);
            }
          }
        }
        const redactKeystrokes =
          usingVault ||
          String(activeNodeObj.inputType || "").toLowerCase() === "password" ||
          isSecretSlotName(activeNodeObj.targetSlotName);
        if (spec.kinematicsLogPath) {
          await appendFile(
            spec.kinematicsLogPath,
            JSON.stringify(
              redactKeystrokes
                ? {
                    op,
                    profileId,
                    nodeId: activeNodeObj.id,
                    inputMode: cmd.inputMode || "append_or_fill",
                    vaultHandle: usingVault ? cmd.textPayload : "<redacted>",
                    redacted: true,
                    pacingProfile,
                  }
                : {
                    op,
                    profileId,
                    nodeId: activeNodeObj.id,
                    inputMode: cmd.inputMode || "append_or_fill",
                    keystrokeCount: strokes.length,
                    delaysMs: strokes.map((s) => s.delayMs),
                    pacingProfile,
                  },
            ) + "\n",
            "utf8",
          );
        }
        const frame = observeViewport();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: typeEffectDelta,
          latencyMs: Date.now() - t0,
          extractedItems: [],
          kinematics: redactKeystrokes
            ? {
                inputMode: cmd.inputMode || "append_or_fill",
                vaultHandle: usingVault ? cmd.textPayload : "<redacted>",
                redacted: true,
                pacingProfile,
              }
            : {
                inputMode: cmd.inputMode || "append_or_fill",
                keystrokeCount: strokes.length,
                pacingProfile,
              },
          frame,
        };
      }

      if (op === "KEY_PRESS_COMBO") {
        if (cmd.comboPayload === "Escape") {
          for (const n of liveNodes) {
            if (n.inModal || n.isModalBackdrop) n.connected = false;
          }
          if (parentStack.length === 0 && modalAnchorScrollY !== null) {
            scrollY = modalAnchorScrollY;
            modalAnchorScrollY = null;
          }
        }
        const frame = observeViewport();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: 0,
          latencyMs: Date.now() - t0,
          extractedItems: [],
          frame,
        };
      }

      if (op === "WHEEL_SCROLL") {
        const totalDx = Number(cmd.scrollDx || 0);
        const totalDy = Number(cmd.scrollDy ?? (totalDx === 0 ? 480 : 0));
        const pulses = planInertialWheelPulses(totalDx, totalDy, pacingProfile);
        let containerScrollDelta = 0;
        let domAddedCount = 0;
        const scrollTarget = cmd.targetElemKey ? keyToWeak.get(cmd.targetElemKey)?.deref() : null;
        if (scrollTarget && scrollTarget.connected) {
          const beforeX = scrollTarget.innerScrollX;
          const beforeY = scrollTarget.innerScrollY;
          for (const p of pulses) {
            if (scrollTarget.scrollableAxes.includes("x")) {
              scrollTarget.innerScrollX = Math.max(
                0,
                Math.min(scrollTarget.maxInnerScrollX, scrollTarget.innerScrollX + p.dx),
              );
            }
            if (scrollTarget.scrollableAxes.includes("y")) {
              scrollTarget.innerScrollY = Math.max(
                0,
                Math.min(scrollTarget.maxInnerScrollY, scrollTarget.innerScrollY + p.dy),
              );
            }
            const pSleep = Math.round(p.dtMs * timeScale);
            if (pSleep > 0) await sleepMs(pSleep);
          }
          const dX = scrollTarget.innerScrollX - beforeX;
          const dY = scrollTarget.innerScrollY - beforeY;
          containerScrollDelta = Math.abs(dY) >= Math.abs(dX) ? dY : dX;
          if (Math.abs(containerScrollDelta) > 2 && scrollTarget.onScrollEffect) {
            domAddedCount += applyEffect(scrollTarget.onScrollEffect);
            scrollTarget.onScrollEffect = null;
          }
        } else {
          const maxS = maxScrollYOf();
          for (const p of pulses) {
            scrollY = Math.max(0, Math.min(maxS, scrollY + p.dy));
            const pSleep = Math.round(p.dtMs * timeScale);
            if (pSleep > 0) await sleepMs(pSleep);
          }
        }
        if (spec.kinematicsLogPath) {
          await appendFile(
            spec.kinematicsLogPath,
            JSON.stringify({
              op,
              profileId,
              targetElemKey: cmd.targetElemKey || "",
              pulseCount: pulses.length,
              pulses,
              containerScrollDelta: Number(containerScrollDelta.toFixed(2)),
              pacingProfile,
            }) + "\n",
            "utf8",
          );
        }
        const frame = observeViewport();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount,
          containerScrollDelta: Number(containerScrollDelta.toFixed(2)),
          latencyMs: Date.now() - t0,
          extractedItems: [],
          kinematics: {
            pulseCount: pulses.length,
            scrollDx: totalDx,
            scrollDy: totalDy,
            pacingProfile,
          },
          frame,
        };
      }

      if (op === "WAIT_VISUAL_SETTLE") {
        let domAddedCount = 0;
        if (visualLoadingSteps > 0) {
          visualLoadingSteps -= 1;
        }
        if (visualLoadingSteps === 0 && Array.isArray(spec.nodesAfterSettle)) {
          for (const raw of spec.nodesAfterSettle.splice(0)) {
            liveNodes.push(instantiateNode(raw));
            domAddedCount += 1;
          }
        }
        if (waitEffectsQueue.length > 0) {
          domAddedCount += applyEffect(waitEffectsQueue.shift());
        }
        await sleepMs(15);
        const frame = observeViewport();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount,
          latencyMs: Date.now() - t0,
          extractedItems: [],
          frame,
        };
      }

      if (op === "BROWSER_NAV_OP") {
        if (cmd.navKind === "close_child_and_pop" && parentStack.length > 0) {
          popChildWindow(null);
        } else {
          if (navHistory.length > 1) navHistory.pop();
          if (sameTabHistory.length > 0) {
            const prev = sameTabHistory.pop();
            liveNodes = prev.liveNodes;
            extraVisibleTexts = prev.extraVisibleTexts;
            scrollX = prev.scrollX;
            scrollY = prev.scrollY;
            activeNodeObj = prev.activeNodeObj;
          }
          nextDocEpoch += 1;
          docEpoch = nextDocEpoch;
        }
        const frame = observeViewport();
        return {
          ok: true,
          actuationStatus: "executed",
          refusalCode: "",
          domAddedCount: 0,
          latencyMs: Date.now() - t0,
          extractedItems: [],
          frame,
        };
      }

      return {
        ok: true,
        actuationStatus: "executed",
        refusalCode: "",
        domAddedCount: 0,
        latencyMs: Date.now() - t0,
        extractedItems: [],
        frame: observeViewport(),
      };
    },
    async close() {},
  };
}

// ============================================================================
// Main Line-Delimited JSON Stdio Loop with Single Outer try/finally Cleanup
// ============================================================================
import {searchRoutes} from "./search-routes.mjs";
const SEARCH_ROUTES=new Map(searchRoutes);
const SEARCH_READ_OPS=new Set(["OBSERVE_VIEWPORT","EXTRACT_VIEWPORT_BATCH","WHEEL_SCROLL","WAIT_VISUAL_SETTLE"]);
const isWebSearch=goal=>(goal?.goalKind ?? goal?.goal_kind)==="web_search";

async function egoProfile({profile,url,goal},{bindings,dedicated}) {
  let id=Object.hasOwn(bindings,profile) ? bindings[profile] :
    (Object.hasOwn(bindings,"") && profile!=="media-default" && validateIsolatedProfile(profile).ok ? bindings[""] : undefined);
  const media=profile==="media-default";
  const web=isWebSearch(goal);
  let route;
  if (media || web) {
    const target=new URL(url);
    route=SEARCH_ROUTES.get(target.origin+target.pathname);
    const fixed=Object.entries(route?.fixed??{});
    const condition=goal.conditions?.[0];
    if ((media && web) || id!==(media?"Default":"nn-browser") || !route || Boolean(route.engine)!==web ||
        (web && (goal.searchResults || condition?.required===false ||
          !Number.isSafeInteger(condition?.targetCount) || condition.targetCount<1)) ||
        target.username || target.password || target.hash ||
        (goal.followNextPage===true && !route.next) ||
        (goal.loadMore===true && !route.more) ||
        target.searchParams.size!==1+fixed.length || !target.searchParams.get(route.param)?.trim() ||
        fixed.some(([key,value])=>target.searchParams.get(key)!==value) ||
        goal.conditions?.length!==1 || goal.conditions[0]?.kind!=="extract_items" ||
        goal.riskRecovery || goal.allowNavBack || goal.whenAppears || goal.statusCondition)
      throw new Error(web?"INVALID_WEB_SEARCH":"INVALID_MEDIA_SEARCH");
  } else if (id!=="nn-browser")
    throw new Error("INVALID_EGO_PROFILE");
  const available=await globalThis.profiles();
  if (!media) {
    // A local binding pins a newly provisioned blank profile by both name and SDK ID.
    // Never switch to another profile when a pin is invalid or has become default.
    if (dedicated!==null && (dedicated?.name!=="nn-browser-isolated" ||
        typeof dedicated.id!=="string" || !/^Profile [1-9][0-9]*$/.test(dedicated.id)))
      throw new Error("INVALID_EGO_PROFILE");
    const matches=available.filter(p=>p.name===(dedicated?.name ?? "nn-browser"));
    if (!matches.length) throw new Error("EGO_PROFILE_NOT_FOUND");
    if (matches.length===1 && matches[0].isDefault===true) throw new Error("EGO_PROFILE_IS_DEFAULT");
    if (matches.length!==1 || matches[0].isDefault!==false ||
        (dedicated ? matches[0].id!==dedicated.id :
          matches[0].id!=="Profile 1" && !validateIsolatedProfile(matches[0].id).ok))
      throw new Error("INVALID_EGO_PROFILE");
    id=matches[0].id;
  }
  if (available.filter(p=>p.id===id).length!==1 || !available.some(p=>p.id===id && p.isDefault===media))
    throw new Error("EGO_PROFILE_NOT_FOUND");
  return {id,route};
}

async function egoSpace(options,bindings) {
  const {id,route}=await egoProfile(options,bindings);
  const space=await globalThis.taskSpace("nn-browser "+randomUUID(),{profileId:id});
  try {
    return {media:route,
      page:space.page("p1"),finish:options=>space.finish(options)};
  } catch (error) {
    await space.finish({keep:[]});
    throw error;
  }
}

// Ego executes source and owns stdio. Keep SDK output off the native JSONL channel.
async function bridgeEgo() {
  const bindings=JSON.parse(process.env.NN_BROWSER_EGO_PROFILES ?? "{}");
  if (!bindings || typeof bindings!=="object" || Array.isArray(bindings))
    throw new Error("INVALID_EGO_BINDINGS");
  let dedicated=null;
  try {
    dedicated=JSON.parse(await readFile(join(homedir(),".nn-node","nn-browser-ego.json"),"utf8")) ?? false;
  } catch (error) {
    if (error.code!=="ENOENT") dedicated=false;
  }
  // An explicit environment map is authoritative, including an empty map.
  if (process.env.NN_BROWSER_EGO_PROFILES===undefined) {
    if (dedicated?.alias==="iso-search") bindings["iso-search"]="nn-browser";
    else if (dedicated===null) bindings[""]="nn-browser";
  }
  const dir=await mkdtemp("/tmp/nn-ego-");
  const path=dir+"/driver";
  const server=createServer();
  let socket, child, timer, deadline;
  const stop=()=>{
    if(deadline) return;
    child.kill("SIGTERM");
    deadline=setTimeout(()=>child.kill("SIGKILL"),1000);
  };
  const disconnected=()=>{
    clearTimeout(timer);
    timer=setTimeout(stop,3000);
  };
  try {
    server.once("connection",stream=>{
      clearTimeout(timer);
      server.close();
      socket=stream;
      stream.on("error",stop);
      stream.once("close",disconnected);
      process.stdin.once("end",disconnected);
      // The SDK does not inherit custom environment variables.
      stream.write(JSON.stringify({bindings,dedicated,vaultJson:process.env.NN_BROWSER_VAULT_JSON ?? null,vaultFile:process.env.NN_BROWSER_VAULT_FILE ?? null})+"\n");
      process.stdin.pipe(stream);
      stream.pipe(process.stdout,{end:false});
    });
    server.listen(path);
    await once(server,"listening");
    const url=new URL(import.meta.url);
    url.searchParams.set("egoSocket",path);
    child=spawn("ego-browser",["nodejs","-e","await import("+JSON.stringify(url.href)+")"],
      {stdio:["ignore","ignore","inherit"]});
    timer=setTimeout(stop,15000);
    process.once("SIGTERM",stop);
    process.once("SIGINT",stop);
    const [code]=await once(child,"close");
    if(code!==0 || !socket) throw new Error("EGO_RUNTIME_FAILED");
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    process.stdin.off("end",disconnected);
    process.off("SIGTERM",stop);
    process.off("SIGINT",stop);
    process.stdin.pause();
    socket?.off("close",disconnected);
    socket?.destroy();
    server.close();
    await rm(dir,{recursive:true,force:true});
  }
}

let activeSession = null;
let closing = false;

async function closeActiveSession() {
  if (closing) return;
  closing = true;
  const s = activeSession;
  activeSession = null;
  if (s) {
    try {
      await s.close();
    } catch {
      // deterministic cleanup
    }
  }
}

async function runDriverLoop(input,output,pageHost) {
  const egoRuntime=pageHost===egoSpace;
  let bindings;
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, async () => {
      await closeActiveSession();
      process.exit(0);
    });
  }
  const writeJsonLine=obj=>output.write(`${JSON.stringify(obj)}\n`);
  const rl = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (pageHost===egoSpace) {
        bindings=JSON.parse(line);
        injectedVaultJson=bindings.vaultJson ?? null;
        injectedVaultFile=bindings.vaultFile ?? null;
        pageHost=options=>egoSpace(options,bindings);
        continue;
      }
      const trimmed = line.trim();
      if (!trimmed) continue;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        writeJsonLine({ ok: false, errorCode: "BAD_JSON", message: "invalid json line" });
        continue;
      }

      if (msg.cmd === "CLOSE") {
        await closeActiveSession();
        writeJsonLine({ ok: true });
        break;
      }

      if (msg.cmd === "OPEN" || msg.cmd === "DOCTOR") {
        const gate = validateIsolatedProfile(msg.profileId);
        if (!gate.ok) {
          writeJsonLine(gate);
          process.exitCode = 4;
          break;
        }
        try {
          if (msg.cmd==="OPEN" && msg.goal?.goalKind==="page_read") {
            const url=new URL(msg.url);
            if(!/^https?:\/\/[^/@?#\\\s]+(?:[/?#]|$)/i.test(msg.url) || url.username || url.password)
              throw new Error("INVALID_READ_URL");
            if(typeof pageHost!=="function") throw new Error("PAGE_BACKEND_REQUIRED");
          }
          if (msg.cmd==="DOCTOR") {
            if (!egoRuntime) throw new Error("EGO_RUNTIME_REQUIRED");
            await egoProfile({profile:gate.profileId},bindings);
            writeJsonLine({ok:true});
            continue;
          }
          const loopbackSearchFixture = msg.goal?.allowLoopbackFixture === true
            && isWebSearch(msg.goal)
            && (() => { try { return isLoopbackHost(new URL(msg.url).hostname); } catch { return false; } })();
          if ((gate.profileId==="media-default" || (isWebSearch(msg.goal) && !loopbackSearchFixture)) && !egoRuntime)
            throw new Error("EGO_RUNTIME_REQUIRED");
          if (Object.hasOwn(msg.goal ?? {}, "searchResults")) {
            const spec=msg.goal.searchResults;
            const fills=msg.goal.conditions.filter(c=>c.kind==="fill_slot" && c.slotName===spec?.slotName);
            const submits=msg.goal.conditions.filter(c=>c.kind==="click_target" && c.id===spec?.submitId);
            if (!spec || typeof pageHost!=="function" ||
                !["https:", "http:"].includes(new URL(msg.url).protocol) ||
                ![spec.slotName,spec.submitId,spec.queryParam,spec.path,spec.itemPathPrefix].every(v=>typeof v==="string" && v.trim()) ||
                !spec.path.startsWith("/") || !spec.itemPathPrefix.startsWith("/") ||
                !spec.itemPathPrefix.endsWith("/") || spec.itemPathPrefix==="/" ||
                fills.length!==1 || !fills[0].expectedValue || fills[0].required===false ||
                submits.length!==1 || !submits[0].expectedValue || submits[0].required===false)
              throw new Error("INVALID_SEARCH_RESULTS");
          }
          if (Object.hasOwn(msg.goal ?? {}, "statusCondition") && !msg.statusTo)
            throw new Error("STATUS_CONDITION_ENGINE_REQUIRED");
          const sessionOpts = {
            profileTier: msg.profileTier || "Tier0_Ephemeral",
            initialScrollY: Number(msg.initialScrollY || 0),
            listing: msg.listing,
            readRegion: msg.readRegion,
          };
          if (typeof pageHost === "function") {
            const statusTo = msg.statusTo ?? msg.goal?.whenAppears?.to?.trim();
            activeSession = await openPageBackend(pageHost, gate.profileId, msg.url, msg.goal, statusTo, sessionOpts);
          } else {
            if (msg.listing) throw new Error("PAGE_BACKEND_REQUIRED");
            activeSession = await openHttpViewportEngine(gate.profileId, msg.url, msg.goal, sessionOpts);
          }
          writeJsonLine({
            ok: true,
            mode: activeSession.mode,
            profileId: gate.profileId,
            profileTier: sessionOpts.profileTier,
          });
        } catch (err) {
          writeJsonLine({
            ok: false,
            errorCode: "SESSION_OPEN_ERROR",
            message: String(err?.message || err),
          });
        }
        continue;
      }

      if (!activeSession) {
        writeJsonLine({
          ok: false,
          errorCode: "NO_ACTIVE_SESSION",
          message: "OPEN must succeed before OBSERVE or ACTUATE",
        });
        continue;
      }

      if (msg.cmd === "OBSERVE") {
        try {
          const frame = await activeSession.observe(msg.watchMs);
          writeJsonLine({ ok: true, frame });
        } catch (err) {
          writeJsonLine({
            ok: false,
            errorCode: "OBSERVATION_INCOMPLETE",
            message: String(err?.message || err),
          });
        }
        continue;
      }

      if (msg.cmd === "ACTUATE") {
        try {
          const out = await activeSession.actuate(msg);
          writeJsonLine(out);
        } catch (err) {
          writeJsonLine({
            ok: false,
            errorCode: "OBSERVATION_INCOMPLETE",
            message: String(err?.message || err),
          });
        }
        continue;
      }

      writeJsonLine({
        ok: false,
        errorCode: "UNKNOWN_CMD",
        message: `unsupported cmd '${msg.cmd}'`,
      });
    }
  } finally {
    await closeActiveSession();
  }
}

const egoSocket=new URL(import.meta.url).searchParams.get("egoSocket");
if (egoSocket) {
  const socket=createConnection({path:egoSocket,allowHalfOpen:true});
  try { await runDriverLoop(socket,socket,egoSpace); }
  finally { socket.end(); }
} else if (process.env.NN_BROWSER_BACKEND==="ego-browser") {
  await bridgeEgo();
} else {
  await runDriverLoop(process.stdin,process.stdout,
    globalThis.taskSpace ?? (process.env.NN_BROWSER_PLAYWRIGHT ? isolatedChrome : undefined));
}
