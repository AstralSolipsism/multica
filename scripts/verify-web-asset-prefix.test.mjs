import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { DEFAULT_VERIFY_URL, firstStaticUrl, htmlReferences, linkReferences, scanStaticRefs, verifyWebAssetPrefix } from "./verify-web-asset-prefix.mjs";
import { PRODUCTION_ASSET_PREFIX } from "./check-release.mjs";

const script = fileURLToPath(new URL("./verify-web-asset-prefix.mjs", import.meta.url));
const execFileAsync = promisify(execFile);
const PREFIX = PRODUCTION_ASSET_PREFIX;
const ASSET = `${PREFIX}/_next/static/chunks/main.js`;
// One <link> per stylesheet plus the script tag, the shape Next emits.
const page = (refs, link = null) => ({
  status: 200,
  headers: link ? { link } : {},
  body: `<html><head>${refs.slice(0, -1).map(ref => `<link rel="stylesheet" href="${ref}">`).join("")}</head>` +
    `<body><script src="${refs.at(-1)}" async=""></script></body></html>`,
});
// The RSC payload as Next inlines it: JSON strings of a line-based flight
// chunk, inside one JS string.
const flight = (...values) => `<script>(self.__next_f=self.__next_f||[]).push([2,"${values.map((value, index) => `${index + 1}:\\"${value}\\"`).join("\\n")}\\n"])</script>`;

// Answers the scripted Responses in call order; Response bodies are single-use,
// so each entry is a factory invoked per call.
function fetchSequence(responses) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return responses[calls.length - 1]();
  };
  return { fetchImpl, calls };
}
const asset = (cfCacheStatus) => () => new Response("asset", { headers: cfCacheStatus ? { "cf-cache-status": cfCacheStatus } : {} });
const served = (ref) => () => new Response(page([ref]).body);

test("references are the complete attribute values, RSC JSON strings and Link targets that name the path", () => {
  const body = page([`${PREFIX}/_next/static/css/app.css?v=a,b`]).body + flight(`${ASSET}?v=a,b`, `${PREFIX}/_next/static/chunks/late.js`);
  assert.deepEqual(htmlReferences(body).map(({ value, complete }) => [value, complete]), [
    [`${PREFIX}/_next/static/css/app.css?v=a,b`, true],
    [`${ASSET}?v=a,b`, true],
    [`${PREFIX}/_next/static/chunks/late.js`, true],
  ]);
  assert.deepEqual(linkReferences(`<${ASSET}?v=a,b>; rel=preload; as=script, <${PREFIX}/_next/static/css/app.css>; rel=preload; as=style`)
    .map(({ value }) => value), [`${ASSET}?v=a,b`, `${PREFIX}/_next/static/css/app.css`]);
  assert.deepEqual(htmlReferences("<html><body>login</body></html>"), []);
  assert.deepEqual(linkReferences(""), []);
});

test("a value that only contains the production origin is reported whole, in every carrier", () => {
  // [carrier, text, the whole value reported]
  for (const [extract, text, reported] of [
    [htmlReferences, page([`https://other.example/cache/${ASSET}`]).body, `https://other.example/cache/${ASSET}`],
    [htmlReferences, page([`https://other.example/cache(${ASSET})`]).body, `https://other.example/cache(${ASSET})`],
    [htmlReferences, page([`https://other.example/bundle?files='${ASSET}'`]).body, `https://other.example/bundle?files='${ASSET}'`],
    [htmlReferences, page([`https://other.example/bundle?files=base.js,${ASSET}`]).body, `https://other.example/bundle?files=base.js,${ASSET}`],
    // An escaped quote inside an attribute value is no JSON string: the value stays whole.
    [htmlReferences, page([`https://other.example/x\\"${ASSET}\\"`]).body, `https://other.example/x\\"${ASSET}\\"`],
    [htmlReferences, page(["/_next/static/chunks/main.js"]).body, "/_next/static/chunks/main.js"],
    [htmlReferences, page(["//static.outlune.com/_next/static/chunks/main.js"]).body, "//static.outlune.com/_next/static/chunks/main.js"],
    [htmlReferences, page(["https://static.outlune.com.evil.test/_next/static/chunks/main.js"]).body, "https://static.outlune.com.evil.test/_next/static/chunks/main.js"],
    [htmlReferences, `<img srcset="${ASSET} 1x, https://other.example/_next/static/b.png 2x">`, `${ASSET} 1x, https://other.example/_next/static/b.png 2x`],
    [htmlReferences, flight(`https://other.example/cache/${ASSET}`), `https://other.example/cache/${ASSET}`],
    [linkReferences, `<https://other.example/b?f=a,<${ASSET}>>`, `https://other.example/b?f=a,<${ASSET}`],
    [linkReferences, `<https://other.example/b?files=base.js,${ASSET}>`, `https://other.example/b?files=base.js,${ASSET}`],
    [linkReferences, "</_next/static/chunks/main.js>; rel=preload", "/_next/static/chunks/main.js"],
  ]) {
    const references = extract(text);
    assert.deepEqual(scanStaticRefs(references, PREFIX), { hits: 1, violations: [reported] }, text);
    assert.equal(firstStaticUrl(references, PREFIX), null, text);
  }
});

test("an occurrence outside every carrier or an unclosed value is a violation", () => {
  for (const [extract, text] of [
    [htmlReferences, `<p>see ${ASSET} here</p>`],
    [htmlReferences, `<script>load('${ASSET}')</script>`],
    [htmlReferences, `<body><script src=${ASSET} async></script></body>`],
    [htmlReferences, `<link rel="stylesheet" href="${ASSET}`],
    // A plain quote inside an open JSON string leaves the script string malformed.
    [htmlReferences, `<script>self.__next_f.push([1,"a:\\"https://other.example/x"${ASSET}"\\n"])</script>`],
    [linkReferences, `<${ASSET}; rel=preload`],
    [linkReferences, `${ASSET}; rel=preload`],
  ]) {
    const references = extract(text);
    assert.equal(references.length, 1, text);
    assert.equal(references[0].complete, false, text);
    assert.equal(scanStaticRefs(references, PREFIX).violations.length, 1, text);
    assert.equal(firstStaticUrl(references, PREFIX), null, text);
  }
});

test("a page whose every static reference carries the prefix passes and samples the first asset twice", async () => {
  const { fetchImpl, calls } = fetchSequence([served(`${PREFIX}/_next/static/css/app.css`), asset("MISS"), asset("HIT")]);
  assert.deepEqual(await verifyWebAssetPrefix({ url: "https://web.example.com/login", fetchImpl, requireCfHit: true }), {
    url: "https://web.example.com/login",
    asset_prefix: PREFIX,
    hits: 1,
    sample: `${PREFIX}/_next/static/css/app.css`,
    requests: [{ attempt: 1, status: 200, cf_cache_status: "MISS" }, { attempt: 2, status: 200, cf_cache_status: "HIT" }],
  });
  assert.deepEqual(calls.map(call => call.url), ["https://web.example.com/login", `${PREFIX}/_next/static/css/app.css`, `${PREFIX}/_next/static/css/app.css`]);
  // The sampled URL is the complete reference, query included; the Link header
  // and the RSC payload are read with the body.
  for (const [headers, body, hits, sample] of [
    [{ link: `<${ASSET}?v=a,b>; rel=preload; as=script` }, "<html><body></body></html>", 1, `${ASSET}?v=a,b`],
    [{}, page([`${ASSET}?v=a,b`]).body + flight(`${ASSET}`, `${PREFIX}/_next/static/css/app.css`), 3, `${ASSET}?v=a,b`],
  ]) {
    const { fetchImpl, calls } = fetchSequence([() => new Response(body, { headers }), asset(), asset()]);
    const result = await verifyWebAssetPrefix({ fetchImpl });
    assert.equal(result.hits, hits);
    assert.equal(result.sample, sample);
    assert.deepEqual(calls.map(call => call.url), [DEFAULT_VERIFY_URL, sample, sample]);
  }
  // A rejected page is never sampled.
  const { fetchImpl: mixed, calls: mixedCalls } = fetchSequence([() => new Response(page([ASSET]).body, { headers: { link: "</_next/static/chunks/late.js>; rel=preload" } })]);
  const error = await verifyWebAssetPrefix({ fetchImpl: mixed }).then(() => null, error => error);
  assert.equal(error?.message, "1 of 2 /_next/static/ references on https://multica.outlune.com/login do not start with https://static.outlune.com: \"/_next/static/chunks/late.js\"");
  assert.equal(mixedCalls.length, 1, "no asset request follows a rejected page");
});

test("non-200 pages, missing, same-origin or foreign references and bad asset responses fail precisely", async () => {
  const pageUrl = DEFAULT_VERIFY_URL;
  const unprefixed = "do not start with https://static.outlune.com: ";
  const redirect = (location) => () => new Response(null, { status: 302, headers: { location } });
  for (const { name, responses, requireCfHit, message } of [
    { name: "page status", responses: [() => new Response("upstream", { status: 503 })], message: `${pageUrl} returned HTTP 503, expected 200` },
    { name: "page redirect", responses: [redirect(pageUrl), served(ASSET)], message: `${pageUrl} returned HTTP 302, expected 200` },
    { name: "no static reference", responses: [() => new Response("<html><body>other app</body></html>")], message: `${pageUrl} references no /_next/static/ asset — is this the web app page?` },
    { name: "same-origin fallback", responses: [served("/_next/static/chunks/main.js")], message: `1 of 1 /_next/static/ references on ${pageUrl} ${unprefixed}` },
    { name: "foreign origin", responses: [served("https://static.example.com/_next/static/chunks/main.js")], message: `1 of 1 /_next/static/ references on ${pageUrl} ${unprefixed}` },
    { name: "asset status", responses: [served(ASSET), () => new Response("miss", { status: 404 })], message: `${ASSET} returned HTTP 404 on request 1, expected 200` },
    { name: "asset redirect", responses: [served(ASSET), redirect(ASSET), asset("HIT")], message: `${ASSET} returned HTTP 302 on request 1, expected 200` },
    { name: "cache miss", responses: [served(ASSET), asset("MISS"), asset("MISS")], requireCfHit: true, message: `${ASSET} second response cf-cache-status is "MISS", expected "HIT"` },
    { name: "no cache header", responses: [served(ASSET), asset(), asset()], requireCfHit: true, message: `${ASSET} second response cf-cache-status is null, expected "HIT"` },
  ]) {
    const { fetchImpl, calls } = fetchSequence(responses);
    await assert.rejects(verifyWebAssetPrefix({ fetchImpl, requireCfHit }), error => {
      assert.equal(error.name, "Error", name);
      // The excerpt after the colon depends on the page, so compare the diagnosis up to it.
      assert.ok(error.message.startsWith(message), `${name}: ${error.message}`);
      assert.ok(calls.every(call => call.options.redirect === "manual"), `${name}: redirects are never followed`);
      return true;
    }, name);
  }
  await assert.rejects(verifyWebAssetPrefix({ assetPrefix: " /// ", fetchImpl: served(ASSET) }), { message: "asset prefix must not be empty" });
  // A network failure names the request; undici alone only says "fetch failed".
  const { fetchImpl: offline } = fetchSequence([() => { throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }); }]);
  await assert.rejects(verifyWebAssetPrefix({ fetchImpl: offline }), { message: `request to ${pageUrl} failed: ECONNREFUSED` });
});

// The server lives in this process, so the CLI must run without blocking the
// event loop (spawnSync would deadlock the request it is waiting for).
async function runCli(args) {
  return execFileAsync(process.execPath, [script, ...args], { encoding: "utf8" })
    .then(({ stdout }) => ({ status: 0, stdout, stderr: "" }), ({ code, stdout, stderr }) => ({ status: code, stdout, stderr }));
}

test("CLI verifies a served page over real HTTP and exits nonzero on a same-origin fallback", async t => {
  let origin = "";
  let assetHits = 0;
  const assetRequests = [];
  const chunk = "/_next/static/chunks/main.js";
  const pages = {
    "/login": () => page([`${origin}${chunk}`]).body,
    "/fallback": () => page([chunk]).body,
    "/wrapped": () => page([`https://other.example/cache${origin}${chunk}`]).body,
    "/queried": () => page([`${origin}${chunk}?v=a,b`]).body,
    "/gone": () => page([`${origin}/_next/static/chunks/gone.js?v=a,b`]).body,
  };
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://127.0.0.1");
    if (pages[pathname]) {
      response.writeHead(200, { "content-type": "text/html" }).end(pages[pathname]());
    } else if (pathname === "/redirect") {
      response.writeHead(302, { location: "/login" }).end();
    } else {
      assetRequests.push(request.url);
      // Served only under its complete query: the truncated form does not exist.
      const missing = request.url === "/_next/static/chunks/gone.js?v=a,b";
      response.writeHead(missing ? 404 : 200, { "content-type": "application/javascript", "cf-cache-status": assetHits++ ? "HIT" : "MISS" })
        .end(missing ? "missing" : "asset");
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  origin = `http://127.0.0.1:${server.address().port}`;
  const run = url => runCli(["--url", url, "--asset-prefix", origin, "--require-cf-hit"]);
  const healthy = await run(`${origin}/login`);
  assert.equal(healthy.status, 0, healthy.stderr);
  assert.deepEqual(JSON.parse(healthy.stdout), {
    ok: true, url: `${origin}/login`, asset_prefix: origin, hits: 1, sample: `${origin}${chunk}`,
    requests: [{ attempt: 1, status: 200, cf_cache_status: "MISS" }, { attempt: 2, status: 200, cf_cache_status: "HIT" }],
  });
  assert.deepEqual(assetRequests, [chunk, chunk], "the sampled asset is requested twice as the page names it");
  // The server receives the complete reference, commas in the query included.
  const queried = await run(`${origin}/queried`);
  assert.equal(queried.status, 0, queried.stderr);
  assert.equal(JSON.parse(queried.stdout).sample, `${origin}${chunk}?v=a,b`);
  assert.deepEqual(assetRequests.slice(-2), [`${chunk}?v=a,b`, `${chunk}?v=a,b`]);
  const gone = await run(`${origin}/gone`);
  assert.equal(gone.status, 1, "an asset missing under its complete query fails the check");
  assert.equal(gone.stderr.trim(), `[verify-web-asset-prefix] ${origin}/_next/static/chunks/gone.js?v=a,b returned HTTP 404 on request 1, expected 200`);
  assert.equal(assetRequests.at(-1), "/_next/static/chunks/gone.js?v=a,b");
  // Everything below is rejected on the page alone: no asset is ever requested.
  const requestsBefore = assetRequests.length;
  const fallback = await run(`${origin}/fallback`);
  assert.equal(fallback.status, 1, fallback.stderr);
  assert.equal(fallback.stdout, "", "a failed check reports nothing as verified");
  assert.equal(fallback.stderr.trimEnd(), `[verify-web-asset-prefix] 1 of 1 /_next/static/ references on ${origin}/fallback do not start with ${origin}: "${chunk}"`,
    "the complete offending reference is reported");
  // A reference wrapping the origin inside another origin's URL is that other
  // origin's reference.
  const wrapped = await run(`${origin}/wrapped`);
  assert.equal(wrapped.status, 1, wrapped.stderr);
  assert.equal(wrapped.stderr.trimEnd(), `[verify-web-asset-prefix] 1 of 1 /_next/static/ references on ${origin}/wrapped do not start with ${origin}: "https://other.example/cache${origin}${chunk}"`);
  // A redirect to a healthy page is not this page answering 200.
  const redirect = await run(`${origin}/redirect`);
  assert.equal(redirect.status, 1, redirect.stderr);
  assert.equal(redirect.stderr.trim(), `[verify-web-asset-prefix] ${origin}/redirect returned HTTP 302, expected 200`);
  assert.equal(assetRequests.length, requestsBefore, "a rejected page never requests an asset");
  // An empty explicit prefix is a configuration error, never a same-origin pass.
  const empty = await runCli(["--url", `${origin}/login`, "--asset-prefix", "///"]);
  assert.equal(empty.status, 1);
  assert.equal(empty.stderr.trim(), "[verify-web-asset-prefix] asset prefix must not be empty");
});
