import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import sharp from "sharp";
import { Hono } from "hono";
import { cors } from "hono/cors";

// Drives the real /t route through real sharp encodes and a cloud cache, and
// checks the headers against the bytes actually sent: the Content-Type must
// name the encoded format on a fresh encode and on a cache hit alike, and
// `Vary: Accept` must be there exactly when Accept chose the format.
//
// The transform stages files in ./temp and ./cache, so this file runs in its
// own scratch directory (node --test gives every test file its own process).
// Logging goes to plain, silenced JSON: the development pino-pretty transport
// runs in a worker thread that dies once the process changes directory.

const CHROME_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const CHROME_ACCEPT =
  "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";

let originalCwd: string;
let scratch: string;
let jpeg: Buffer;
let png: Buffer;
let createTransformRoute: typeof import("./transform").createTransformRoute;

before(async () => {
  process.env.NODE_ENV = "production";
  process.env.LOG_LEVEL = "silent";
  ({ createTransformRoute } = await import("./transform"));
  originalCwd = process.cwd();
  scratch = await mkdtemp(join(tmpdir(), "openinary-variant-"));
  process.chdir(scratch);
  const image = sharp({
    create: { width: 64, height: 48, channels: 3, background: "#c33" },
  });
  jpeg = await image.clone().jpeg().toBuffer();
  png = await image.clone().png().toBuffer();
});

after(async () => {
  process.chdir(originalCwd);
  await rm(scratch, { recursive: true, force: true });
});

/** Format of the bytes themselves, from their magic numbers. */
function sniff(bytes: Buffer): string {
  if (bytes.toString("latin1", 4, 12) === "ftypavif") return "image/avif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("latin1", 1, 4) === "PNG") return "image/png";
  if (bytes.toString("latin1", 0, 4) === "GIF8") return "image/gif";
  return "unknown";
}

/** Cloud storage with a working transform cache, keyed like the real one. */
function memoryStorage(originals: Record<string, Buffer>) {
  const cache = new Map<string, Buffer>();
  const key = (filePath: string, params: unknown) =>
    `${filePath}|${JSON.stringify(params)}`;
  return {
    cache,
    existsOriginal: async (filePath: string) => filePath in originals,
    downloadOriginal: async (filePath: string) => originals[filePath],
    exists: async (filePath: string, params: unknown) =>
      cache.has(key(filePath, params)),
    download: async (filePath: string, params: unknown) =>
      cache.get(key(filePath, params))!,
    upload: async (filePath: string, params: unknown, buffer: Buffer) => {
      cache.set(key(filePath, params), buffer);
    },
    invalidateAllCacheEntries: () => {},
  };
}

function server(storage: ReturnType<typeof memoryStorage>) {
  const app = new Hono();
  // As in apps/api: a function origin makes the middleware write Vary: Origin
  app.use("/*", cors({ origin: (origin) => origin || "*" }));
  app.route(
    "/t",
    createTransformRoute({ storage, queue: {} } as any),
  );
  return async (path: string, headers: Record<string, string> = {}) => {
    const res = await app.request(path, { headers });
    const body = Buffer.from(await res.arrayBuffer());
    return { res, body };
  };
}

const varyNames = (res: Response) =>
  (res.headers.get("vary") ?? "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);

test("explicit f_ serves its own Content-Type, fresh and cached, without Vary: Accept", async () => {
  const get = server(memoryStorage({ "a/photo.jpg": jpeg }));
  const cases: Array<[string, string]> = [
    ["avif", "image/avif"],
    ["webp", "image/webp"],
    ["jpg", "image/jpeg"],
    ["png", "image/png"],
    ["gif", "image/gif"],
  ];

  for (const [f, type] of cases) {
    for (const pass of ["fresh", "cached"]) {
      // A JPEG-only Accept must not change an explicit format
      const { res, body } = await get(`/t/w_32,f_${f}/a/photo.jpg`, {
        Accept: "image/jpeg",
        "User-Agent": CHROME_UA,
      });
      assert.equal(res.status, 200, `f_${f} ${pass}`);
      assert.equal(res.headers.get("content-type"), type, `f_${f} ${pass}`);
      assert.equal(sniff(body), type, `f_${f} ${pass}: bytes match the label`);
      assert.ok(
        !varyNames(res).includes("accept"),
        `f_${f} ${pass}: deterministic, cacheable without Vary: Accept`,
      );
    }
  }
});

test("a negotiated format is labelled by what was encoded and varies on Accept", async () => {
  const storage = memoryStorage({ "a/photo.jpg": jpeg });
  const get = server(storage);
  const url = "/t/c_fit,w_32/a/photo.jpg";
  const cases: Array<[Record<string, string>, string]> = [
    [{ Accept: CHROME_ACCEPT }, "image/avif"],
    [{ Accept: "image/webp,*/*" }, "image/webp"],
    // The Accept header alone decides: a modern UA does not upgrade JPEG
    [{ Accept: "image/jpeg", "User-Agent": CHROME_UA }, "image/jpeg"],
    [{ Accept: "*/*", "User-Agent": "curl/8.7.1" }, "image/jpeg"],
  ];

  for (const pass of ["fresh", "cached"]) {
    for (const [headers, type] of cases) {
      const { res, body } = await get(url, headers);
      const label = `${headers.Accept} ${pass}`;
      assert.equal(res.status, 200, label);
      assert.equal(res.headers.get("content-type"), type, label);
      assert.equal(sniff(body), type, `${label}: bytes match the label`);
      assert.ok(varyNames(res).includes("accept"), `${label}: Vary: Accept`);
      assert.ok(varyNames(res).includes("origin"), `${label}: keeps Vary: Origin`);
    }
  }
  assert.equal(storage.cache.size, 3, "one cache entry per format, not per URL");
});

test("each negotiated variant has its own valid ETag, stable across cache hits", async () => {
  const get = server(memoryStorage({ "a/photo.jpg": jpeg }));
  const url = "/t/w_32/a/photo.jpg";
  const etag = async (accept: string) =>
    (await get(url, { Accept: accept })).res.headers.get("etag")!;

  const avifFresh = await etag("image/avif");
  const avifCached = await etag("image/avif");
  const webp = await etag("image/webp");

  assert.match(avifFresh, /^"[\x21\x23-\x7e]+"$/, "an RFC 9110 entity-tag");
  assert.equal(avifCached, avifFresh);
  assert.notEqual(webp, avifFresh);
});

test("f_auto and a bare URL negotiate like a missing f_", async () => {
  const get = server(memoryStorage({ "a/photo.jpg": jpeg }));
  for (const url of ["/t/f_auto/a/photo.jpg", "/t/a/photo.jpg"]) {
    const avif = await get(url, { Accept: CHROME_ACCEPT });
    const plain = await get(url, { Accept: "image/jpeg" });
    assert.equal(avif.res.headers.get("content-type"), "image/avif", url);
    assert.equal(sniff(avif.body), "image/avif", url);
    assert.equal(plain.res.headers.get("content-type"), "image/jpeg", url);
    assert.equal(sniff(plain.body), "image/jpeg", url);
    assert.ok(varyNames(avif.res).includes("accept"), url);
  }
});

test("a PNG negotiated for a legacy client stays PNG", async () => {
  const get = server(memoryStorage({ "a/logo.png": png }));
  const { res, body } = await get("/t/w_32/a/logo.png", { Accept: "image/png" });
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(sniff(body), "image/png");
  assert.ok(varyNames(res).includes("accept"));
});

test("a missing file answers 404 without Vary: Accept", async () => {
  const get = server(memoryStorage({}));
  const { res } = await get("/t/w_32/a/missing.jpg", { Accept: CHROME_ACCEPT });
  assert.equal(res.status, 404);
  assert.ok(!varyNames(res).includes("accept"));
});

test("a video f_ on an image source is negotiated, not mislabelled", async () => {
  const get = server(memoryStorage({ "a/photo.jpg": jpeg }));
  const { res, body } = await get("/t/w_32,f_mp4/a/photo.jpg", { Accept: "image/webp" });
  assert.equal(res.headers.get("content-type"), "image/webp");
  assert.equal(sniff(body), "image/webp");
  assert.ok(varyNames(res).includes("accept"));
});

test("a legacy client gets a GIF as GIF and a transparent WebP as PNG", async () => {
  // A 1x1, two-frame GIF (red, then blue), written by hand: the bundled sharp
  // cannot assemble an animation. Each frame's LZW data is clear, index, end.
  const frame = (lzw: number[]) => [
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, // 100 ms delay
    0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, // 1x1 at 0,0
    0x02, lzw.length, ...lzw, 0x00,
  ];
  const animated = Buffer.from([
    ...Buffer.from("GIF89a"), 1, 0, 1, 0, 0x80, 0, 0,
    0xff, 0x00, 0x00, 0x00, 0x00, 0xff, // palette: red, blue
    0x21, 0xff, 0x0b, ...Buffer.from("NETSCAPE2.0"), 0x03, 0x01, 0, 0, 0x00,
    ...frame([0x44, 0x01]),
    ...frame([0x4c, 0x01]),
    0x3b,
  ]);
  assert.equal((await sharp(animated, { animated: true }).metadata()).pages, 2);
  const transparent = await sharp({
    create: { width: 16, height: 16, channels: 4, background: "#0f00" },
  })
    .webp({ lossless: true })
    .toBuffer();
  const get = server(
    memoryStorage({ "a/anim.gif": animated, "a/logo.webp": transparent }),
  );

  const gif = await get("/t/w_16/a/anim.gif", { Accept: "*/*" });
  assert.equal(gif.res.headers.get("content-type"), "image/gif");
  assert.equal(sniff(gif.body), "image/gif");
  // Frames beyond the first are lost today for every f_ (transformImage opens
  // sources without { animated: true }); that is outside this format check.

  const png = await get("/t/w_16/a/logo.webp", { Accept: "image/png" });
  assert.equal(png.res.headers.get("content-type"), "image/png");
  assert.equal(sniff(png.body), "image/png");
  assert.equal((await sharp(png.body).metadata()).hasAlpha, true);
});

test("a cache entry whose bytes are not in its key's format is re-encoded", async () => {
  const storage = memoryStorage({ "a/photo.jpg": jpeg });
  const get = server(storage);
  const url = "/t/w_24/a/photo.jpg";
  await get(url, { Accept: "image/avif" });

  // What an older build's compression fallback left behind: the source's
  // JPEG bytes under the AVIF key, in both caches.
  for (const key of storage.cache.keys()) storage.cache.set(key, jpeg);
  await rm("cache", { recursive: true, force: true });

  const { res, body } = await get(url, { Accept: "image/avif" });
  assert.equal(res.headers.get("content-type"), "image/avif");
  assert.equal(sniff(body), "image/avif", "served re-encoded, not as stored");
  assert.equal(sniff([...storage.cache.values()][0]), "image/avif", "entry repaired");
});

test("a rasterised svg is labelled by its raster format, varies on Accept, stays sandboxed", async () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="8" fill="#c33"/></svg>',
  );
  const get = server(memoryStorage({ "brand/logo.svg": svg }));
  const cases: Array<[string, string]> = [
    [CHROME_ACCEPT, "image/avif"],
    ["image/png", "image/png"], // the transparency-keeping baseline
  ];
  for (const pass of ["fresh", "cached"]) {
    for (const [accept, type] of cases) {
      const { res, body } = await get("/t/w_20/brand/logo.svg", { Accept: accept });
      const label = `${accept} ${pass}`;
      assert.equal(res.status, 200, label);
      assert.equal(res.headers.get("content-type"), type, label);
      assert.equal(sniff(body), type, label);
      assert.ok(varyNames(res).includes("accept"), label);
      assert.ok(res.headers.get("content-security-policy"), `${label}: svg CSP kept`);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff", label);
    }
  }
});

test("MP4 bytes under an AVIF key are re-encoded, not served as AVIF", async () => {
  const storage = memoryStorage({ "a/photo.jpg": jpeg });
  const get = server(storage);
  const url = "/t/w_20/a/photo.jpg";
  await get(url, { Accept: "image/avif" });

  // Same container as AVIF (ISO-BMFF ftyp), but an MP4 brand
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 0x18]),
    Buffer.from("ftypmp42", "latin1"),
    Buffer.alloc(64),
  ]);
  for (const key of storage.cache.keys()) storage.cache.set(key, mp4);
  await rm("cache", { recursive: true, force: true });

  const { res, body } = await get(url, { Accept: "image/avif" });
  assert.equal(res.headers.get("content-type"), "image/avif");
  assert.equal(sniff(body), "image/avif", "re-encoded, not the cached MP4");
  assert.equal(sniff([...storage.cache.values()][0]), "image/avif", "entry repaired");
});
