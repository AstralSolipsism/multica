#!/usr/bin/env node
// Post-release check (OL-1864): the deployed web app must reference
// /_next/static through the CDN origin baked into its build, never same-origin
// nor through another host. Fetches one page without following redirects,
// requires every /_next/static/ reference in the HTML body and the Link
// header to start with the expected prefix, then fetches the first
// referenced asset twice (the second response must be a CDN cache hit with
// --require-cf-hit). Node built-ins only; no regex. A reference is the
// complete value enclosing the path in one of Next's own shapes: an HTML
// attribute value `"…"`, a JSON string `\"…\"` of the RSC payload inside a
// <script>, or a `<…>` target of the Link header. An occurrence outside them,
// an unclosed value, or one with whitespace or an angle bracket inside is a
// violation.
import { isCliEntrypoint, normalizeAssetPrefix, parseCli, PRODUCTION_ASSET_PREFIX } from "./check-release.mjs";

export const DEFAULT_VERIFY_URL = "https://multica.outlune.com/login";
const STATIC_PATH = "/_next/static/";
const EXCERPT_LIMIT = 160;
const NOT_A_URL = " \t\n\r<>";

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

/**
 * The quoted spans of `text`, outermost first: `"…"` (an attribute value or a
 * JS string) and, nested inside a script body, `\"…\"` (a JSON string of the
 * RSC payload). `end` is -1 while a span is left open; the last open span is
 * the innermost one.
 */
function quotedSpans(text) {
  // `[from, to)` of every script body, past its opening tag.
  const bodies = [];
  for (let at = text.indexOf("<script"), close = -1; at !== -1; at = text.indexOf("<script", close + 1)) {
    close = text.indexOf("</script>", at);
    bodies.push([text.indexOf(">", at), close === -1 ? text.length : close]);
    if (close === -1) break;
  }
  const spans = [];
  for (let at = text.indexOf('"'); at !== -1; at = text.indexOf('"', at + 1)) {
    let backslashes = 0;
    while (text[at - 1 - backslashes] === "\\") backslashes++;
    const escaped = backslashes % 2 === 1;
    // `\"` delimits a JSON string inside a script body only; elsewhere it is part of the value.
    if (escaped && !bodies.some(([from, to]) => from < at && at < to)) continue;
    const top = spans.findLast(span => span.end === -1);
    if (top?.escaped === escaped) top.end = at - (escaped ? 1 : 0);
    // A plain quote while a JSON string is open leaves that JS string malformed: nothing opens.
    else if (!escaped && top) continue;
    else spans.push({ escaped, start: at + 1, end: -1 });
  }
  return spans;
}

/** The `<…>` targets of a Link header in order, each up to its first `>`; `end` is -1 while one is left open. */
function bracketedSpans(text) {
  const spans = [];
  for (let start = text.indexOf("<"), end = -1; start !== -1; start = text.indexOf("<", end + 1)) {
    end = text.indexOf(">", start);
    spans.push({ start: start + 1, end });
    if (end === -1) break;
  }
  return spans;
}

/**
 * One entry per reference in `text` naming the path: the value of the innermost
 * span enclosing it, or an excerpt outside every span; `complete` is false for
 * an unclosed span and for such an occurrence.
 */
function referencesIn(text, spans) {
  const references = [];
  let last;
  for (let at = text.indexOf(STATIC_PATH); at !== -1; at = text.indexOf(STATIC_PATH, at + 1)) {
    // The innermost span enclosing the occurrence; several in one span are one reference.
    const span = spans.findLast(candidate => candidate.start <= at && (candidate.end === -1 || candidate.end > at));
    if (span && span === last) continue;
    last = span;
    const value = span ? text.slice(span.start, span.end === -1 ? text.length : span.end)
      : `${at > 60 ? "…" : ""}${text.slice(Math.max(0, at - 60), at + STATIC_PATH.length + 40)}…`;
    references.push({ value, complete: !!span && span.end !== -1 });
  }
  return references;
}

/** The references of an HTML body: attribute values and the JSON strings of its RSC payload. */
export const htmlReferences = body => referencesIn(body, quotedSpans(body));
/** The references of a Link header: its `<…>` targets. */
export const linkReferences = link => referencesIn(link, bracketedSpans(link));

const isPrefixed = ({ value, complete }, assetPrefix) => complete
  && ![...value].some(char => NOT_A_URL.includes(char))
  && value.startsWith(assetPrefix + STATIC_PATH);

/** Extracted references counted, with those not naming `<assetPrefix>/_next/static/` as violations. */
export function scanStaticRefs(references, assetPrefix) {
  return { hits: references.length, violations: references.filter(reference => !isPrefixed(reference, assetPrefix)).map(reference => reference.value) };
}

/** The first extracted reference naming the prefix, as the page wrote it, or null. */
export function firstStaticUrl(references, assetPrefix) {
  return references.find(reference => isPrefixed(reference, assetPrefix))?.value ?? null;
}

export async function verifyWebAssetPrefix({
  url = DEFAULT_VERIFY_URL,
  assetPrefix = PRODUCTION_ASSET_PREFIX,
  requireCfHit = false,
  fetchImpl = fetch,
} = {}) {
  const prefix = normalizeAssetPrefix(assetPrefix);
  requireThat(prefix !== "", "asset prefix must not be empty");
  const headers = { "user-agent": "labrastro-verify-web-asset-prefix" };
  const request = async target => {
    try {
      // A 302 whose landing page answers 200 is not this request answering 200.
      return await fetchImpl(target, { headers, redirect: "manual" });
    } catch (error) {
      // undici only says "fetch failed"; name the request that did.
      throw new Error(`request to ${target} failed: ${error.cause?.code ?? error.cause?.message ?? error.message}`);
    }
  };
  const page = await request(url);
  requireThat(page.status === 200, `${url} returned HTTP ${page.status}, expected 200`);
  const body = await page.text();
  // Validation and sampling read the same extraction.
  const references = [...htmlReferences(body), ...linkReferences(page.headers.get("link") ?? "")];
  const { hits, violations } = scanStaticRefs(references, prefix);
  requireThat(hits > 0, `${url} references no ${STATIC_PATH} asset — is this the web app page?`);
  const shown = violations.slice(0, 3)
    .map(value => JSON.stringify(value.length > EXCERPT_LIMIT ? `${value.slice(0, EXCERPT_LIMIT)}…` : value)).join(", ");
  requireThat(violations.length === 0,
    `${violations.length} of ${hits} ${STATIC_PATH} references on ${url} do not start with ${prefix}: `
      + shown + (violations.length > 3 ? `, … and ${violations.length - 3} more` : ""));

  const sample = firstStaticUrl(references, prefix);
  const requests = [];
  for (const attempt of [1, 2]) {
    const asset = await request(sample);
    const cfCacheStatus = asset.headers.get("cf-cache-status");
    await asset.arrayBuffer();
    requireThat(asset.status === 200, `${sample} returned HTTP ${asset.status} on request ${attempt}, expected 200`);
    if (attempt === 2 && requireCfHit) {
      requireThat(cfCacheStatus === "HIT", `${sample} second response cf-cache-status is ${JSON.stringify(cfCacheStatus)}, expected "HIT"`);
    }
    requests.push({ attempt, status: asset.status, cf_cache_status: cfCacheStatus });
  }
  return { url, asset_prefix: prefix, hits, sample, requests };
}

if (isCliEntrypoint(import.meta.url)) {
  try {
    const { values } = parseCli({
      url: { type: "string", default: DEFAULT_VERIFY_URL },
      "asset-prefix": { type: "string", default: PRODUCTION_ASSET_PREFIX },
      "require-cf-hit": { type: "boolean", default: false },
    });
    const result = await verifyWebAssetPrefix({
      url: values.url,
      assetPrefix: values["asset-prefix"],
      requireCfHit: values["require-cf-hit"],
    });
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  } catch (error) {
    console.error(`[verify-web-asset-prefix] ${error.message}`);
    process.exitCode = 1;
  }
}
