import { mkdir, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

export function sanitizeSegment(raw, fallback = "item") {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : fallback;
}

export function inferPlatformFromUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (host.includes("weibo")) return "weibo";
    if (host.includes("zhihu")) return "zhihu";
    if (host.includes("xiaohongshu")) return "xiaohongshu";
    if (host.includes("bilibili")) return "bilibili";
    if (host.includes("douban")) return "douban";
    if (host.includes("juejin")) return "juejin";
    return sanitizeSegment(host, "web");
  } catch {
    return "unknown";
  }
}

export function formatDateStamp(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

/**
 * Builds `<outputRoot>/<keyword>/<platform>/<YYYY-MM-DD>/` and creates it.
 */
export async function prepareRunDirectory(outputRoot, keyword, pageUrl, date = new Date()) {
  const keywordDir = sanitizeSegment(keyword, "query");
  const platform = inferPlatformFromUrl(pageUrl);
  const dateStr = formatDateStamp(date);
  const runDir = resolve(outputRoot, keywordDir, platform, dateStr);
  const postsDir = join(runDir, "posts");
  await mkdir(postsDir, { recursive: true });
  return {
    outputRoot: resolve(outputRoot),
    keywordDir,
    platform,
    date: dateStr,
    runDir,
    postsDir,
  };
}

function guessExtFromUrlAndType(url, contentType, fallbackExt) {
  const ct = (contentType || "").toLowerCase();
  if (ct.includes("png")) return ".png";
  if (ct.includes("webp")) return ".webp";
  if (ct.includes("gif")) return ".gif";
  if (ct.includes("jpeg") || ct.includes("jpg")) return ".jpg";
  if (ct.includes("mp4")) return ".mp4";
  try {
    const ext = extname(new URL(url).pathname).toLowerCase();
    if (ext && ext.length <= 5) return ext;
  } catch {
    // ignore
  }
  return fallbackExt;
}

/**
 * Downloads media URLs into `targetDir` using optional headers (Cookie / Referer).
 * Never throws on individual asset failures; records `{ cdnUrl, localPath, ok, bytes, error }`.
 */
export async function downloadMediaList(urls, targetDir, options = {}) {
  const results = [];
  if (!urls || urls.length === 0) return results;
  await mkdir(targetDir, { recursive: true });

  const prefix = options.prefix ?? "media";
  const fallbackExt = options.fallbackExt ?? ".bin";
  const headers = options.headers ?? {};

  for (let i = 0; i < urls.length; i += 1) {
    const cdnUrl = urls[i];
    try {
      const resp = await fetch(cdnUrl, { headers, signal: AbortSignal.timeout(10000) });
      if (!resp.ok) {
        results.push({ cdnUrl, localPath: null, ok: false, bytes: 0, error: `http_${resp.status}` });
        continue;
      }
      const arrBuf = await resp.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      const ext = guessExtFromUrlAndType(cdnUrl, resp.headers.get("content-type"), fallbackExt);
      const filePath = join(targetDir, `${prefix}_${String(i + 1).padStart(3, "0")}${ext}`);
      await writeFile(filePath, buf);
      results.push({ cdnUrl, localPath: filePath, ok: true, bytes: buf.byteLength });
    } catch (err) {
      results.push({ cdnUrl, localPath: null, ok: false, bytes: 0, error: err?.message ?? String(err) });
    }
  }
  return results;
}

export async function writeJsonFile(filePath, data) {
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return filePath;
}
