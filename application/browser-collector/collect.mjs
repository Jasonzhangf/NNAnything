#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openNativeCollectorModelBundle } from "./native-model-bundle.mjs";
import { runCollectorPipeline } from "./nodes.mjs";
import { runWithEgoBrowser, registerAppCleanup } from "../sdk/app-runtime.mjs";

function parseArgs(argv) {
  const out = {
    fetchImages: true,
    fetchVideos: false,
    targetLinkCount: 20,
    targetCommentCount: 15,
    outputRoot: resolve(process.cwd(), "collector-output"),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--config" && v) {
      out.configPath = resolve(v);
      i += 1;
    } else if (k === "--url" && v) {
      out.pageUrl = v;
      i += 1;
    } else if (k === "--keyword" && v) {
      out.keyword = v;
      i += 1;
    } else if (k === "--count" && v) {
      out.targetLinkCount = Number(v);
      i += 1;
    } else if (k === "--comment-count" && v) {
      out.targetCommentCount = Number(v);
      i += 1;
    } else if (k === "--out" && v) {
      out.outputRoot = resolve(v);
      i += 1;
    } else if (k === "--model-dir" && v) {
      out.modelBinDir = resolve(v);
      i += 1;
    } else if (k === "--fetch-images" && v) {
      out.fetchImages = v === "true" || v === "1";
      i += 1;
    } else if (k === "--fetch-videos" && v) {
      out.fetchVideos = v === "true" || v === "1";
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const config = args.configPath
  ? JSON.parse(await readFile(args.configPath, "utf8"))
  : {
      pageUrl: args.pageUrl,
      keyword: args.keyword,
      targetLinkCount: args.targetLinkCount,
      outputRoot: args.outputRoot,
      modelBinDir: args.modelBinDir,
      detail: {
        enabled: true,
        targetCommentCount: args.targetCommentCount,
        fetchImages: args.fetchImages,
        fetchVideos: args.fetchVideos,
      },
    };

if (!config.pageUrl || !config.keyword || (!config.modelBinDir && !config.inferUrl)) {
  console.error("Usage: node application/browser-collector/collect.mjs --url <pageUrl> --keyword <kw> --count <n> --model-dir <nnbin-dir> [--out <root>] [--fetch-images true|false] [--fetch-videos true|false]");
  process.exit(1);
}

await runWithEgoBrowser(fileURLToPath(import.meta.url), process.argv.slice(2), async ({ taskSpace }) => {
const bundle = await openNativeCollectorModelBundle(config.inferUrl || config.modelBinDir);
const unregisterBundle = registerAppCleanup(() => bundle.close());
const task = await taskSpace(`app-collector-${Date.now()}`, { profileId: config.profileId ?? "Default" });
const page = task.page("p1");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cursorPos = { x: 400, y: 300 };

const { sampleHumanPacingStep, sampleJitteredPointerPath } = await import("../../dist/training.js");

const driver = {
  async goto(url) {
    try {
      await page.goto(url, { waitUntil: "domcontentloaded" });
      await sleep(2200);
      return { ok: true, url: await page.evaluate(() => location.href) };
    } catch (err) {
      return { ok: false, url, error: err?.message ?? String(err) };
    }
  },
  async observeSearchPage(queryText) {
    return await page.evaluate((qt) => {
      const vh = window.innerHeight || 800;
      const vw = window.innerWidth || 1280;
      const scrollY = window.scrollY || 0;
      const scrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight || vh;
      const bodyText = (document.body?.innerText || "").slice(0, 6000);
      const isErrorPage = /(404|not found|页面不存在|无法访问|出错了|抱歉，您访问的页面)/i.test((document.title || "") + " " + bodyText.slice(0, 400))
        && document.querySelectorAll("input, [contenteditable='true']").length === 0;
      const anchors = Array.from(document.querySelectorAll("a[href]"));
      const obstacleDetected = /(扫码登录|请先登录|安全验证|验证码|访问受限|操作频繁)/i.test(bodyText)
        && anchors.length < 15
        && document.querySelectorAll("input[type='search'], input[type='text'], input:not([type])").length === 0;

      const searchInputs = [];
      const inputs = Array.from(document.querySelectorAll("input[type='search'], input[type='text'], input:not([type])"));
      for (let i = 0; i < inputs.length; i += 1) {
        const el = inputs[i];
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 16 || r.bottom < 0 || r.top > vh) continue;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
        const meta = ((el.getAttribute("placeholder") || "") + " " + (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("name") || "") + " " + (el.className || "")).toLowerCase();
        const isSearchLike = el.type === "search" || /(search|query|keyword|q\b|搜索|查找|大家都在搜|搜一搜)/.test(meta);
        const inHeader = !!el.closest("header, nav, [class*='header'], [class*='Header']") || r.top < 64;
        searchInputs.push({ inputRef: "input-" + i, foregroundVisible: true, scoreHint: (isSearchLike ? 4 : 1) + (r.width > 300 ? 4 : r.width > 140 ? 1 : 0) + (!inHeader ? 2 : 0) });
      }

      const qLower = (qt || "").toLowerCase();
      const links = [];
      for (let i = 0; i < anchors.length; i += 1) {
        const a = anchors[i];
        const r = a.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const text = (a.innerText || a.textContent || "").trim();
        const href = a.href || "";
        if (!/^https?:\/\//i.test(href)) continue;
        const inLandmarkChrome = !!a.closest("nav, header, footer, aside, [role='navigation'], [role='complementary'], [role='contentinfo'], [role='tab'], [role='tablist'], [class*='header'], [class*='nav'], [class*='footer'], [class*='Footer'], [class*='side'], [class*='Side'], [class*='page'], [class*='Tabs'], [class*='avatar'], [class*='author'], .name, .info");
        const cardWrap = a.closest("section, article, .card-wrap, [class*='card'], [class*='Card'], [class*='note'], [class*='item'], [class*='Item'], .ContentItem");
        const cardText = cardWrap ? (cardWrap.innerText || "").trim() : "";
        let isNonPostLink = false;
        try {
          const u = new URL(href);
          const p = u.pathname;
          isNonPostLink = p === "/"
            || u.hostname.startsWith("app.")
            || u.hostname === "t.cn"
            || p === "/weibo"
            || p.startsWith("/weibo/")
            || p === "/related"
            || /^\/u\/\d+\/?$/.test(p)
            || /^\/\d{5,}\/?$/.test(p)
            || /^\/people\/[^/]+\/?$/.test(p)
            || /^#.*#$/.test(text);
        } catch {
          isNonPostLink = true;
        }
        links.push({
          linkRef: "link-" + i,
          href,
          text,
          cardId: cardWrap ? (cardWrap.getAttribute("data-id") || cardWrap.getAttribute("mid") || ("card-" + i)) : null,
          foregroundVisible: true,
          intersectsViewport: r.bottom > 0 && r.top < vh,
          inMainOrContentRegion: !inLandmarkChrome && !isNonPostLink && r.left < vw * 0.85 && r.top >= 0,
          inNavOrHeaderOrFooter: inLandmarkChrome || isNonPostLink || r.top < 72,
          inRepeatedListItem: !!cardWrap && !inLandmarkChrome && !isNonPostLink,
          hasQueryTokenMatch: qLower.length > 0 && (text.toLowerCase().includes(qLower) || cardText.toLowerCase().includes(qLower)),
          textLenBand: text.length === 0 ? 0 : text.length < 15 ? 1 : 2,
          hasAdjacentSnippetText: cardText.length > 24,
          isPaginationOrControlLink: !!a.closest("[class*='page'], .Pagination"),
          isExternalOrAdLike: isNonPostLink || /(\.pdf($|\?)|beian|icp|jubao|shjbzx|login|signin|register|share|report|comment|like|repost|fav|ad|promo)/i.test(href) || /(分享|收藏|赞|评论|转发|举报|登录|备案|许可证|资格证书)/.test(text),
          depthBand: cardWrap ? "middle" : "shallow",
          multiAnchorPageChanged: true,
          noNewObstacleOverlay: !obstacleDetected,
        });
      }

      const paginationCandidates = [];
      const pagEls = Array.from(document.querySelectorAll(".m-page a, .s-page a, [class*='page'] a, [class*='page'] button, a.next, a.prev, button"));
      for (let i = 0; i < pagEls.length; i += 1) {
        const el = pagEls[i];
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const text = (el.innerText || el.textContent || "").trim();
        const cueMeta = (text + " " + (el.getAttribute("aria-label") || "") + " " + (el.getAttribute("title") || "") + " " + (el.getAttribute("rel") || "") + " " + (el.className || "")).toLowerCase();
        const hasNextCue = /(next|下一页|下页|›|»)/i.test(cueMeta);
        const hasPrevCue = /(prev|上一页|上页|‹|«)/i.test(cueMeta);
        const isNumericPageLink = /^\d+$/.test(text);
        if (!hasNextCue && !hasPrevCue && !isNumericPageLink) continue;
        paginationCandidates.push({
          controlRef: "pag-" + i,
          foregroundVisible: true,
          isButtonOrLink: el.tagName === "A" || el.tagName === "BUTTON",
          inPaginationContainer: !!el.closest(".m-page, .s-page, [class*='page'], .Pagination"),
          inNavOrHeader: !!el.closest("nav, header"),
          hasNextCue,
          hasPrevCue,
          isNumericPageLink,
          isDisabledOrCurrent: el.hasAttribute("disabled") || /cur|active|disabled/i.test(el.className || ""),
          nearBottomOfResults: r.top + scrollY > scrollHeight * 0.45,
          textLenBand: text.length === 0 ? 0 : text.length <= 4 ? 1 : 2,
        });
      }

      return {
        url: location.href,
        isErrorPage,
        obstacleDetected,
        scrollY,
        viewportHeight: vh,
        scrollHeight,
        historyLength: history.length,
        hasExplicitEndCue: /(没有更多|已经到底|暂无更多|到底了|没有找到相关|end of results|no more)/i.test(bodyText),
        searchInputs,
        links,
        paginationCandidates,
      };
    }, queryText);
  },
  async submitSearch(inputRef, keyword, pacing) {
    const idx = Number(inputRef.replace("input-", ""));
    const rect = await page.evaluate((i) => {
      const inputs = Array.from(document.querySelectorAll("input[type='search'], input[type='text'], input:not([type])"));
      const el = inputs[i];
      if (!el) return null;
      el.scrollIntoView({ block: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }, idx);
    if (!rect) return { ok: false, error: "search_input_not_found" };
    const path = sampleJitteredPointerPath(cursorPos, rect, pacing);
    for (const pt of path) {
      await page.mouse.move(pt.x, pt.y);
      await sleep(25 + Math.floor(Math.random() * 35));
    }
    cursorPos = path[path.length - 1];
    await page.mouse.click(cursorPos.x, cursorPos.y);
    await sleep(sampleHumanPacingStep(pacing).actionDelayMs);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.insertText(keyword);
    await sleep(200);
    const beforeUrl = await page.evaluate(() => location.href);
    await page.keyboard.press("Enter");
    await sleep(1400);
    const afterUrl = await page.evaluate(() => location.href);
    if (afterUrl === beforeUrl) {
      const btnRect = await page.evaluate((i) => {
        const inputs = Array.from(document.querySelectorAll("input[type='search'], input[type='text'], input:not([type])"));
        const el = inputs[i];
        const scope = el?.closest("form, [class*='search'], [class*='Search']") || el?.parentElement?.parentElement;
        const btn = scope?.querySelector("button, [role='button'], [class*='btn'], [class*='Btn'], [class*='icon'], svg");
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
      }, idx);
      if (btnRect) await page.mouse.click(btnRect.x, btnRect.y);
    }
    await sleep(sampleHumanPacingStep(pacing).paginationDelayMs + 800);
    return { ok: true };
  },
  async scrollBy(deltaPx, delayMs) {
    await page.evaluate((d) => window.scrollBy({ top: d, behavior: "smooth" }), deltaPx);
    await sleep(delayMs);
  },
  async clickPagination(controlRef, pacing) {
    const idx = Number(controlRef.replace("pag-", ""));
    const rect = await page.evaluate((i) => {
      const els = Array.from(document.querySelectorAll(".m-page a, .s-page a, [class*='page'] a, [class*='page'] button, a.next, a.prev, button"));
      const el = els[i];
      if (!el) return null;
      el.scrollIntoView({ block: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }, idx);
    if (!rect) return false;
    const path = sampleJitteredPointerPath(cursorPos, rect, pacing);
    for (const pt of path) {
      await page.mouse.move(pt.x, pt.y);
      await sleep(25 + Math.floor(Math.random() * 35));
    }
    cursorPos = rect;
    await page.mouse.click(rect.x, rect.y);
    await sleep(sampleHumanPacingStep(pacing).paginationDelayMs);
    return true;
  },
  async observeDetailPage() {
    return await page.evaluate(() => {
      const vh = window.innerHeight || 800;
      const scrollY = window.scrollY || 0;
      const scrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight || vh;
      const bodyText = (document.body?.innerText || "").slice(0, 6000);
      const title = (document.querySelector("h1, h2, .QuestionHeader-title, .title")?.innerText || document.title || "").trim();
      const postAuthor = (document.querySelector(".AuthorInfo-name, main header a[href*='/u/'], main header [class*='_name_'], [class*='_name_'], .name, [class*='author'] a, [class*='username']")?.innerText || "").trim();
      const mainBodyEl = document.querySelector("[class*='detail_wbtext'], [class*='_wbtext_'], .wbpro-feed-content, .RichContent-inner, [class*='note-content'], #detail-desc, article, main");
      const mainBodyText = (mainBodyEl?.innerText || bodyText).trim().slice(0, 1500);
      const images = Array.from(document.querySelectorAll(".wbpro-feed-content img, .RichContent-inner img, [class*='note-slider'] img, [class*='woo-picture'] img, article img"))
        .filter((img) => {
          if (img.closest("nav, header, footer, aside, [class*='recommend'], [class*='Recommend'], [class*='comment'], [class*='Comment'], [class*='avatar']")) return false;
          const r = img.getBoundingClientRect();
          return (img.naturalWidth >= 120 || r.width >= 80) && (img.naturalHeight >= 120 || r.height >= 80);
        })
        .map((img) => img.currentSrc || img.src || "")
        .filter((src) => src.startsWith("http") && !/(avatar|icon|logo|emoji|face|qrcode|banner)/i.test(src));
      const videos = Array.from(document.querySelectorAll("video, video source"))
        .map((v) => v.currentSrc || v.src || "")
        .filter((src) => src.startsWith("http"));

      const commentScope = document.querySelector("[class*='comment'], [class*='Comment'], #comment, .Comments-container, .wbpro-list");
      const commentScopeTop = commentScope ? commentScope.getBoundingClientRect().top + scrollY : vh * 0.4;
      const contentBlockCandidates = [];
      const blockEls = Array.from(document.querySelectorAll("h1, h2, [class*='detail_wbtext'], [class*='_wbtext_'], .wbpro-feed-content, .RichContent-inner, [class*='note-content'], #detail-desc, main header a[href*='/u/'], main header [class*='name'], [class*='_name_'], [class*='author'] a, [class*='username'], article p"));
      for (let i = 0; i < blockEls.length && contentBlockCandidates.length < 30; i += 1) {
        const el = blockEls[i];
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
        if (!txt || txt.length > 1500) continue;
        const inPageChrome = !!el.closest("nav, footer, aside, [role='navigation'], [role='banner'], [class*='nav'], [class*='Bar'], [class*='bar']")
          || (!!el.closest("header") && !el.closest("main, article"));
        const inComm = !!el.closest("[class*='comment'], [class*='Comment'], #comment, .wbpro-list, [class*='recommend'], [class*='Recommend']");
        const isHeading = /^H[1-3]$/.test(el.tagName) || /title/i.test(el.className || "");
        const isAuthorNode = !!el.closest("[class*='author'], .name, [class*='username'], [class*='_nick_']") || /_name_|author|username/i.test(el.className || "") || (!!el.closest("main header, article header") && el.tagName === "A" && /\/u\/\d+/.test(el.getAttribute("href") || ""));
        const isBodyNode = /detail_wbtext|wbpro-feed-content|RichContent-inner|note-content|detail-desc/i.test(el.className || el.id || "") || el.tagName === "P";
        const hasChrome = /^(返回|关注|公开|搜索结果|内容声明|转发|评论|赞)$/.test(txt) || /访问量/.test(txt.slice(0, 30));
        contentBlockCandidates.push({
          blockRef: "cb-" + i,
          text: txt,
          foregroundVisible: true,
          inMainContentRegion: !inPageChrome && !inComm,
          inNavOrHeaderOrChrome: inPageChrome || hasChrome,
          inCommentOrRecommend: inComm,
          isHeadingOrTitleTag: isHeading,
          isAuthorLinkOrNameNode: isAuthorNode && !inComm,
          isParagraphOrArticleText: isBodyNode && !inComm,
          beforeCommentRegion: (r.top + scrollY) < commentScopeTop,
          textLenBand: txt.length < 15 ? 0 : txt.length < 60 ? 1 : 2,
          hasChromeControlWords: hasChrome,
        });
      }
      const rawItems = Array.from(document.querySelectorAll("[class*='comment-item'], [class*='CommentItem'], [class*='comment_item'], [class*='list-item'], [class*='reply-item'], .CommentItemV2, .wbpro-list .item1, [class*='Comments'] [role='listitem'], [class*='Comment'] [data-id], [class*='comment'] [data-id]"));
      const commentCandidates = [];
      let prevLeft = null;
      for (let i = 0; i < rawItems.length; i += 1) {
        const el = rawItems[i];
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const txt = (el.innerText || "").trim();
        if (txt.length < 2) continue;
        const author = (el.querySelector("[class*='author'], [class*='name'], a[href*='people'], a[href*='user'], a[href*='/u/']")?.innerText || "").trim();
        const isReplySub = !!el.closest("[class*='sub-comment'], [class*='child'], [class*='reply-list'], [class*='Nested']");
        const indented = prevLeft !== null && r.left - prevLeft > 16;
        if (!isReplySub) prevLeft = r.left;
        commentCandidates.push({
          blockRef: "c-" + i,
          commentKey: (author || "anon") + "::" + txt.slice(0, 48),
          author,
          text: txt.slice(0, 240),
          parentKey: null,
          foregroundVisible: true,
          inCommentRegion: !!el.closest("[class*='comment'], [class*='Comment'], #comment") || (r.top + scrollY) >= commentScopeTop,
          afterMainContent: (r.top + scrollY) >= commentScopeTop * 0.8,
          inRepeatedItemList: rawItems.length > 1,
          hasAuthorOrAvatarSibling: Boolean(author || el.querySelector("img")),
          hasTimestampOrLikeSibling: /(\d+分钟前|\d+小时前|今天|昨天|\d{2}-\d{2}|赞|回复)/.test(txt),
          inNavOrRecommendOrAd: !!el.closest("nav, header, footer, [class*='recommend'], [class*='Recommend']"),
          textLenBand: txt.length < 8 ? 0 : txt.length < 60 ? 1 : 2,
          indentDepthBand: isReplySub || indented ? 1 : 0,
          roleFeatures: {
            nestingDepthBand: isReplySub || indented ? 1 : 0,
            indentedFromPrevious: indented,
            insideReplySubContainer: isReplySub,
            hasReplyToTargetCue: /(回复\s*@|回复\s+[^：:\n]+[:：])/.test(txt),
            authorMatchesPostAuthor: Boolean(postAuthor && author && author === postAuthor),
            hasExplicitOpBadge: /(作者|楼主|原PO)/.test(txt.slice(0, 60)),
          },
        });
      }

      const commentControls = [];
      const ctrlEls = Array.from(document.querySelectorAll("button, a, [role='button'], span[class*='more'], div[class*='more'], [class*='show-more']"));
      for (let i = 0; i < ctrlEls.length; i += 1) {
        const el = ctrlEls[i];
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const label = (el.innerText || el.textContent || "").replace(/[\u200b\s]+/g, " ").trim();
        if (!label || label.length > 40) continue;
        const insideComment = !!el.closest("[class*='comment'], [class*='Comment'], #comment, .wbpro-list");
        const hasExpandRepliesCue = /(展开.*回复|查看.*回复|共\d+条回复|展开更多)/.test(label);
        const hasLoadMoreCommentsCue = /(查看更多评论|加载更多评论|更多评论|点击加载|^\d+\s*条评论$|^评论\s*\d+$)/.test(label);
        const hasNextPageCue = /(下一页|next)/i.test(label) && insideComment;
        const isNumericPageLink = /^\d+$/.test(label) && insideComment;
        if (!hasExpandRepliesCue && !hasLoadMoreCommentsCue && !hasNextPageCue && !isNumericPageLink) continue;
        commentControls.push({
          controlRef: "ctrl-" + i,
          label,
          foregroundVisible: true,
          isEnabled: !el.hasAttribute("disabled"),
          insideCommentRegion: insideComment,
          insideSingleCommentThread: !!el.closest("[class*='comment-item'], [class*='CommentItem'], [class*='sub-comment']"),
          hasExpandRepliesCue,
          hasLoadMoreCommentsCue,
          hasNextPageCue,
          isNumericPageLink,
        });
      }

      return {
        url: location.href,
        obstacleDetected: /(扫码登录|请先登录|安全验证|验证码|访问受限)/i.test(bodyText.slice(0, 800)) && mainBodyText.length < 40,
        scrollY,
        viewportHeight: vh,
        scrollHeight,
        hasEndOfCommentsCue: /(没有更多评论|已显示全部|暂无评论|没有更多了|end of comments|no more comments)/i.test(bodyText),
        hasLoadingSpinner: !!document.querySelector("[class*='loading'], [class*='spinner']"),
        mainContent: { title, author: postAuthor, bodyText: mainBodyText, images: Array.from(new Set(images)).slice(0, 12), videos: Array.from(new Set(videos)).slice(0, 6) },
        contentBlockCandidates,
        commentCandidates,
        commentControls,
      };
    });
  },
  async clickDetailControl(controlRef, pacing) {
    const idx = Number(controlRef.replace("ctrl-", ""));
    const rect = await page.evaluate((i) => {
      const els = Array.from(document.querySelectorAll("button, a, [role='button'], span[class*='more'], div[class*='more'], [class*='show-more']"));
      const el = els[i];
      if (!el) return null;
      el.scrollIntoView({ block: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }, idx);
    if (!rect) return false;
    const path = sampleJitteredPointerPath(cursorPos, rect, pacing);
    for (const pt of path) {
      await page.mouse.move(pt.x, pt.y);
      await sleep(25 + Math.floor(Math.random() * 35));
    }
    cursorPos = rect;
    await page.mouse.click(rect.x, rect.y);
    await sleep(sampleHumanPacingStep(pacing).paginationDelayMs);
    return true;
  },
};

try {
  const delivery = await runCollectorPipeline(config, driver, bundle);
  console.log(JSON.stringify(delivery, null, 2));
} finally {
  unregisterBundle();
  bundle.close();
  await task.finish({ keep: [] }).catch(() => {});
}
});
