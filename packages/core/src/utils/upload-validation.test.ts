import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALLOWED_UPLOAD_TYPES,
  allowedUploadExtensions,
  contentTypeForExt,
  deliveryHeadersForExt,
  isDownloadOnlyExt,
  isOriginalOnlyExt,
  rasterImageTypeOf,
  sanitizeUploadContent,
  stripUrlHostile,
  validateUploadContent,
  validateUploadFileType,
} from './upload-validation';

const BASE = 'https://cdn.example.com/t';

// How a key is delivered: the client encodes per segment, the browser parses,
// the transform route decodes per segment.
function roundTrip(key: string): string {
  const url = new URL(
    `${BASE}/${key.split('/').map(encodeURIComponent).join('/')}`,
  );
  return url.pathname
    .slice('/t/'.length)
    .split('/')
    .map(decodeURIComponent)
    .join('/');
}

test('drops the characters that truncate a URL', () => {
  // Reported by a user whose video would not play: the "#" ended the path,
  // so the CDN was asked for "VAULT/The " and answered 404.
  assert.equal(
    stripUrlHostile('VAULT/The #1 clip.mp4'),
    'VAULT/The 1 clip.mp4',
  );
  assert.equal(stripUrlHostile('what now?.png'), 'what now.png');
});

test('drops "%", which would round trip as a different key', () => {
  // Readers decode, so a stored "50%20off.mp4" is looked up as "50 off.mp4".
  assert.equal(stripUrlHostile('50%20off.mp4'), '5020off.mp4');
});

test('drops control characters', () => {
  assert.equal(stripUrlHostile('a\u0000b\u001fc.png'), 'abc.png');
});

test('keeps everything a URL can carry', () => {
  for (const name of [
    'La Marée.png',
    'clip [final].mp4',
    "a+b & c's.jpg",
    'Vidéos/Été 2026/plage.mov',
    'nested/folder/photo.jpg',
  ]) {
    assert.equal(stripUrlHostile(name), name);
  }
});

test('what it returns survives the delivery round trip', () => {
  for (const raw of [
    'VAULT/The #1 clip.mp4',
    'OPTIMIZED/50% off? maybe.mp4',
    'Vidéos/Été 2026/plage.mov',
  ]) {
    const key = stripUrlHostile(raw);
    assert.equal(roundTrip(key), key);
  }
});

test('the raw name does not - which is the bug', () => {
  const url = new URL(`${BASE}/VAULT/The #1 clip.mp4`);
  assert.notEqual(url.hash, '');
  assert.equal(url.pathname.endsWith('.mp4'), false);
});

test("accepts audio and 3D uploads with the MIME variants browsers send", () => {
  assert.ok(validateUploadFileType("sfx.wav", "audio/wav"));
  assert.ok(validateUploadFileType("sfx.wav", "audio/x-wav"));
  assert.ok(validateUploadFileType("track.mp3", "audio/mpeg"));
  assert.ok(validateUploadFileType("amb.ogg", "application/ogg"));
  assert.ok(validateUploadFileType("duck.glb", "model/gltf-binary"));
  // browsers usually send .glb as octet-stream, the same as .psd
  assert.ok(validateUploadFileType("duck.glb", "application/octet-stream"));
  assert.ok(validateUploadFileType("scene.gltf", "model/gltf+json"));
});

test("accepts pdf uploads", () => {
  assert.ok(validateUploadFileType("contract.pdf", "application/pdf"));
  assert.ok(validateUploadFileType("CONTRACT.PDF", "application/pdf"));
  assert.ok(!validateUploadFileType("contract.pdf", "application/octet-stream"));
  assert.ok(!validateUploadFileType("contract.html", "application/pdf"));
  assert.equal(contentTypeForExt("pdf"), "application/pdf");
  assert.ok(allowedUploadExtensions().includes("pdf"));
});

test("still rejects disallowed types and ext/MIME mismatches", () => {
  assert.ok(!validateUploadFileType("logo.svg", "image/png"));
  assert.ok(!validateUploadFileType("page.html", "image/svg+xml"));
  assert.ok(!validateUploadFileType("clip.wav", "video/mp4"));
});

test("the existing image/video whitelist is preserved", () => {
  assert.deepEqual(ALLOWED_UPLOAD_TYPES["image/jpeg"], [".jpg", ".jpeg"]);
  assert.deepEqual(ALLOWED_UPLOAD_TYPES["image/heic"], [".heic", ".heif"]);
  assert.deepEqual(ALLOWED_UPLOAD_TYPES["video/mp4"], [".mp4"]);
  // octet-stream covers the extension-only types: psd, 3D, fonts, encrypted
  assert.deepEqual(ALLOWED_UPLOAD_TYPES["application/octet-stream"], [
    ".psd",
    ".glb",
    ".gltf",
    ".woff2",
    ".woff",
    ".ttf",
    ".otf",
    ".enc",
  ]);
});

test("allowedUploadExtensions lists the accepted types for error messages", () => {
  const exts = allowedUploadExtensions();
  for (const e of ["glb", "gltf", "wav", "mp3", "ogg", "jpg", "mp4", "psd"]) {
    assert.ok(exts.includes(e), `${e} should be listed`);
  }
  // sorted + de-duplicated (aliases like jpeg/jpg both appear once each)
  assert.deepEqual(exts, [...new Set(exts)].sort());
});

test("content-type comes from the same table; unknown falls back to octet-stream", () => {
  assert.equal(contentTypeForExt("glb"), "model/gltf-binary");
  assert.equal(contentTypeForExt("wav"), "audio/wav");
  assert.equal(contentTypeForExt("jpeg"), "image/jpeg"); // alias of jpg
  assert.equal(contentTypeForExt("mp4"), "video/mp4");
  assert.equal(contentTypeForExt("xyz"), "application/octet-stream");
  assert.equal(contentTypeForExt(undefined), "application/octet-stream");
});

// --- content validation (magic bytes) ---------------------------------------
// The MIME type and the extension are both attacker-supplied; the bytes are not.

/** A buffer starting with `head`, padded so length is never what is asserted. */
const body = (head: Buffer | string): Buffer =>
  Buffer.concat([Buffer.from(head as any, "latin1"), Buffer.alloc(64)]);

test("accepts files whose bytes match the extension", () => {
  assert.ok(validateUploadContent("duck.glb", body("glTF\x02\x00\x00\x00")));
  assert.ok(validateUploadContent("scene.gltf", body('  {"asset":{}}')));
  assert.ok(
    validateUploadContent("sfx.wav", body("RIFF\x24\x08\x00\x00WAVEfmt ")),
  );
  assert.ok(validateUploadContent("amb.ogg", body("OggS")));
  assert.ok(validateUploadContent("track.mp3", body("ID3\x03")));
  assert.ok(validateUploadContent("track.mp3", body("\xff\xfb\x90"))); // frame sync
  assert.ok(validateUploadContent("art.psd", body("8BPS")));
  assert.ok(validateUploadContent("photo.jpg", body("\xff\xd8\xff\xe0")));
  assert.ok(validateUploadContent("photo.png", body("\x89PNG\r\n\x1a\n")));
  assert.ok(validateUploadContent("anim.gif", body("GIF89a")));
  assert.ok(validateUploadContent("pic.webp", body("RIFF\x00\x00\x00\x00WEBP")));
  assert.ok(validateUploadContent("clip.mp4", body("\x00\x00\x00\x20ftypisom")));
  assert.ok(validateUploadContent("clip.webm", body("\x1a\x45\xdf\xa3")));
  assert.ok(validateUploadContent("contract.pdf", body("%PDF-1.7\n%\xe2\xe3")));
});

test("rejects a payload renamed to an allowed extension", () => {
  // The case the whitelist alone cannot catch: arbitrary bytes sent as
  // application/octet-stream under a .glb name.
  assert.ok(!validateUploadContent("evil.glb", body("MZ\x90\x00")));   // PE binary
  assert.ok(!validateUploadContent("evil.glb", body("<script>alert(1)")));
  assert.ok(!validateUploadContent("evil.gltf", body("<html><body>")));
  assert.ok(!validateUploadContent("evil.wav", body("<svg onload=")));
  assert.ok(!validateUploadContent("evil.psd", body("#!/bin/sh\n")));
  assert.ok(!validateUploadContent("evil.mp4", body("<!DOCTYPE html>")));
  assert.ok(!validateUploadContent("evil.png", body("\xff\xd8\xff"))); // jpeg as png
  assert.ok(!validateUploadContent("evil.pdf", body("<html><body>")));
});

test("a QuickTime .mov that does not open on ftyp is still accepted", () => {
  // ftyp postdates QuickTime, so files from older cameras and encoders open on
  // another box. Requiring ftyp here would reject uploads that work today -
  // checked against real ffmpeg output, which does write ftyp, and against the
  // legacy layouts, which do not.
  const box = (type: string, size = 8) =>
    Buffer.concat([
      Buffer.from([0, 0, 0, size]),
      Buffer.from(type, "latin1"),
      Buffer.alloc(size - 8),
    ]);
  for (const first of ["wide", "moov", "mdat", "free", "skip", "pnot"]) {
    assert.ok(
      validateUploadContent("clip.mov", Buffer.concat([box(first, 16), box("mdat", 16)])),
      `.mov opening on ${first} should be accepted`,
    );
  }
  // and the common case still works
  assert.ok(validateUploadContent("clip.mov", body("\x00\x00\x00\x14ftypqt  ")));
});

test("empty and truncated files are rejected, not crashed on", () => {
  assert.ok(!validateUploadContent("duck.glb", Buffer.alloc(0)));
  assert.ok(!validateUploadContent("sfx.wav", Buffer.from("RIF")));
});

test("an extension with no signature is left to the whitelist", () => {
  // validateUploadFileType already rejects these; content check must not be the
  // thing that decides, or a newly whitelisted type would silently 400.
  assert.ok(validateUploadContent("notes.txt", body("hello")));
});

test("encrypted files are accepted as bare ciphertext, and only as downloads", () => {
  assert.ok(validateUploadFileType("contract.pdf.enc", "application/octet-stream"));
  assert.ok(!validateUploadFileType("contract.pdf.enc", "application/pdf"));
  assert.equal(contentTypeForExt("enc"), "application/octet-stream");

  // ciphertext has no signature: any content passes, the extension and
  // octet-stream mime are what gate it
  const ciphertext = Buffer.from([0x8f, 0x12, 0xa0, 0x00, 0x77, 0xfe]);
  assert.ok(validateUploadContent("contract.pdf.enc", ciphertext));
  assert.ok(validateUploadContent("contract.enc", Buffer.from([0xff, 0xd8, 0xff, 0x01])));

  assert.ok(isDownloadOnlyExt("enc"));
  assert.ok(isDownloadOnlyExt("ENC"));
  for (const e of ["pdf", "jpg", "mp4", "glb", undefined, "xyz"]) {
    assert.ok(!isDownloadOnlyExt(e), `${e} should render inline`);
  }
});

test("only known non-image, non-video types are original-only", () => {
  for (const e of ["pdf", "enc", "ENC", "mp3", "wav", "ogg", "glb", "gltf", "woff2", "woff", "ttf", "otf"]) {
    assert.ok(isOriginalOnlyExt(e), `${e} is never transformed`);
  }
  // transformable types, and anything unknown, keep the cached-variant cleanup
  for (const e of ["jpg", "png", "webp", "gif", "psd", "heic", "svg", "mp4", "mov", "webm", "xyz", "", undefined]) {
    assert.ok(!isOriginalOnlyExt(e), `${e} may have cached variants`);
  }
});

// --- svg ----------------------------------------------------------------------
// Accepted only as a real SVG document, and only ever stored as its sanitised
// rewrite - see svg-sanitize.test.ts for what the rewrite removes.

const utf8 = (text: string): Buffer => Buffer.from(text, "utf8");

test("svg is accepted as image/svg+xml and served as such", () => {
  assert.ok(validateUploadFileType("logo.svg", "image/svg+xml"));
  assert.ok(validateUploadFileType("LOGO.SVG", "image/svg+xml"));
  assert.equal(contentTypeForExt("svg"), "image/svg+xml");
  assert.ok(allowedUploadExtensions().includes("svg"));
});

test("svg content must be an <svg> document, not HTML or anything else", () => {
  const ok = [
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
    '\ufeff<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    // Illustrator-style prolog: declaration, generator comment, DOCTYPE
    '<?xml version="1.0"?>\n<!-- Generator: Adobe Illustrator 27.0 -->\n' +
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" ' +
      '"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg version="1.1">',
  ];
  for (const text of ok) {
    assert.ok(validateUploadContent("logo.svg", utf8(text)), text);
  }
  const bad = [
    "<html><body><svg></svg></body></html>",
    "<!DOCTYPE html><svg>",
    "<svgx>",
    "<script>alert(1)</script>",
    '<!DOCTYPE svg [<!ENTITY x "y">]><svg>',
    "\x89PNG\r\n\x1a\n",
    "",
  ];
  for (const text of bad) {
    assert.ok(!validateUploadContent("logo.svg", utf8(text)), text);
  }
});

test("an svg upload is stored as its sanitised rewrite", () => {
  const stored = sanitizeUploadContent(
    "logo.svg",
    utf8('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect/></svg>'),
  ).toString();
  assert.equal(stored, '<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>');

  // a document that can't be parsed is rejected, never stored as uploaded
  assert.throws(() => sanitizeUploadContent("logo.svg", utf8("<svg><g></svg>")));

  // every other type is stored byte for byte
  const png = body("\x89PNG\r\n\x1a\n");
  assert.equal(sanitizeUploadContent("photo.png", png), png);
});

test("svg delivery carries the sandbox CSP", () => {
  assert.equal(
    deliveryHeadersForExt("svg")["Content-Security-Policy"],
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
  );
  assert.deepEqual(deliveryHeadersForExt("png"), {});
  assert.deepEqual(deliveryHeadersForExt(undefined), {});
});

// --- fonts --------------------------------------------------------------------

test("web fonts are accepted by magic bytes, as opaque originals", () => {
  assert.ok(validateUploadFileType("Inter.woff2", "font/woff2"));
  assert.ok(validateUploadFileType("Inter.woff", "font/woff"));
  assert.ok(validateUploadFileType("Inter.ttf", "font/ttf"));
  assert.ok(validateUploadFileType("Inter.otf", "font/otf"));
  // what browsers and OSes actually send for fonts
  assert.ok(validateUploadFileType("Inter.woff2", "application/octet-stream"));
  assert.ok(validateUploadFileType("Inter.ttf", "application/x-font-ttf"));
  assert.ok(!validateUploadFileType("Inter.woff2", "font/ttf"));

  assert.ok(validateUploadContent("Inter.woff2", body("wOF2\x00\x01\x00\x00")));
  assert.ok(validateUploadContent("Inter.woff", body("wOFF\x00\x01\x00\x00")));
  assert.ok(validateUploadContent("Inter.ttf", body("\x00\x01\x00\x00\x00\x10")));
  assert.ok(validateUploadContent("Inter.otf", body("OTTO\x00\x0c")));
  // either sfnt flavour is valid under either extension
  assert.ok(validateUploadContent("Inter.ttf", body("OTTO\x00\x0c")));
  assert.ok(validateUploadContent("Inter.otf", body("\x00\x01\x00\x00\x00\x10")));

  assert.ok(!validateUploadContent("evil.woff2", body("wOFF")));
  assert.ok(!validateUploadContent("evil.woff", body("<script>")));
  assert.ok(!validateUploadContent("evil.ttf", body("<svg onload=alert(1)>")));
  assert.ok(!validateUploadContent("evil.otf", body("MZ\x90\x00")));

  assert.equal(contentTypeForExt("woff2"), "font/woff2");
  assert.equal(contentTypeForExt("woff"), "font/woff");
  assert.equal(contentTypeForExt("ttf"), "font/ttf");
  assert.equal(contentTypeForExt("otf"), "font/otf");
});

test("font delivery is CORS-open for cross-origin @font-face", () => {
  for (const e of ["woff2", "woff", "ttf", "OTF"]) {
    assert.equal(deliveryHeadersForExt(e)["Access-Control-Allow-Origin"], "*", e);
  }
});

test("rasterImageTypeOf takes only a real AVIF brand as AVIF", () => {
  const box = (brand: string) =>
    Buffer.concat([
      Buffer.from([0, 0, 0, 0x1c]),
      Buffer.from(`ftyp${brand}`, "latin1"),
      Buffer.alloc(32),
    ]);
  assert.equal(rasterImageTypeOf(box("avif")), "image/avif");
  assert.equal(rasterImageTypeOf(box("avis")), "image/avif");
  for (const brand of ["mp42", "isom", "qt  ", "heic"]) {
    assert.equal(rasterImageTypeOf(box(brand)), undefined, brand);
  }
});
