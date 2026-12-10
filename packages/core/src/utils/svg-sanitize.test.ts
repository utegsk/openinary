import { test } from "node:test";
import assert from "node:assert/strict";
import { SvgSanitizeError, sanitizeSvg } from "./svg-sanitize";

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const XLINK = 'xmlns:xlink="http://www.w3.org/1999/xlink"';

const clean = (svg: string): string =>
  sanitizeSvg(Buffer.from(svg, "utf8")).toString("utf8");

/** Nothing in the output that could run or load anything. */
function assertInert(out: string): void {
  assert.doesNotMatch(out, /<script/i);
  assert.doesNotMatch(out, /foreignObject/i);
  assert.doesNotMatch(out, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(out, /javascript:/i);
  assert.doesNotMatch(out, /https?:\/\/(?!www\.w3\.org\/(?:2000\/svg|1999\/xlink)")/i);
}

test("keeps an ordinary drawing as it is", () => {
  const svg =
    `<svg ${NS} ${XLINK} viewBox="0 0 24 24" width="24" height="24">` +
    `<defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs>` +
    `<g fill="url(#g)" transform="translate(1 1)"><path d="M0 0L10 10Z"/>` +
    `<use xlink:href="#g"/><text x="1" y="2">A &amp; B &lt; C</text></g></svg>`;
  assert.equal(clean(svg), svg);
});

test("strips <script>, CDATA scripts and their content", () => {
  const out = clean(
    `<svg ${NS}><script>alert(1)</script><script><![CDATA[alert(2)]]></script>` +
      `<SCRIPT>alert(3)</SCRIPT><circle r="1"/></svg>`,
  );
  assert.equal(out, `<svg ${NS}><circle r="1"/></svg>`);
});

test("strips foreignObject with its HTML subtree", () => {
  const out = clean(
    `<svg ${NS}><foreignObject><body xmlns="http://www.w3.org/1999/xhtml">` +
      `<img src="x" onerror="alert(1)"/></body></foreignObject><rect/></svg>`,
  );
  assert.equal(out, `<svg ${NS}><rect/></svg>`);
});

test("strips event handlers in any case", () => {
  const out = clean(
    `<svg ${NS} onload="alert(1)"><rect onClick="alert(2)" ONMOUSEOVER="x" width="1"/></svg>`,
  );
  assert.equal(out, `<svg ${NS}><rect width="1"/></svg>`);
});

test("strips javascript: and external links, however they are spelled", () => {
  const out = clean(
    `<svg ${NS} ${XLINK}>` +
      `<a href="javascript:alert(1)"><rect/></a>` +
      `<a xlink:href="java&#x09;script&#58;alert(2)"><rect/></a>` +
      `<a href=" JAVASCRIPT:alert(3)"><rect/></a>` +
      `<a href="https://evil.example/"><rect/></a>` +
      `<a href="#local"><rect/></a>` +
      `<image href="https://tracker.example/p.png"/>` +
      `<image href="file:///etc/passwd"/>` +
      `<image href="data:image/png;base64,iVBORw0KGgo="/>` +
      `<image href="data:image/svg+xml;base64,PHN2Zz4="/>` +
      `</svg>`,
  );
  assertInert(out);
  assert.match(out, /<a href="#local">/);
  assert.match(out, /<image href="data:image\/png;base64,iVBORw0KGgo="\/>/);
  assert.doesNotMatch(out, /svg\+xml/);
  assert.equal((out.match(/<a>/g) ?? []).length, 4);
});

test("removes <use> that points outside the document", () => {
  const out = clean(
    `<svg ${NS} ${XLINK}><use href="https://evil.example/s.svg#x"/>` +
      `<use xlink:href="other.svg#icon"/><use href="data:image/svg+xml,&lt;svg/&gt;#x"/>` +
      `<use href="#icon"/></svg>`,
  );
  assert.equal(out, `<svg ${NS} ${XLINK}><use href="#icon"/></svg>`);
});

test("removes animations that would rewrite a link or a handler", () => {
  const out = clean(
    `<svg ${NS}><a><set attributeName="href" to="javascript:alert(1)"/>` +
      `<animate attributeName="xlink:href" values="javascript:alert(2)"/>` +
      `<animate attributeName="onclick" values="alert(3)"/>` +
      `<animate attributeName="opacity" values="0;1" dur="1s"/><rect/></a></svg>`,
  );
  assert.equal(
    out,
    `<svg ${NS}><a><animate attributeName="opacity" values="0;1" dur="1s"/><rect/></a></svg>`,
  );
});

test("drops elements that switch namespace, and namespaced extras", () => {
  const out = clean(
    `<svg ${NS} xmlns:x="http://www.w3.org/1999/xhtml" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape">` +
      `<x:script>alert(1)</x:script>` +
      `<g xmlns="http://www.w3.org/1999/xhtml"><script>alert(2)</script></g>` +
      `<inkscape:grid/><rect inkscape:label="L" xml:base="javascript:x" width="2"/></svg>`,
  );
  assert.equal(out, `<svg ${NS}><rect width="2"/></svg>`);
});

test("cleans CSS: no @import, no external url(), no escapes", () => {
  const out = clean(
    `<svg ${NS}><style>@import url(https://evil.example/x.css);` +
      `.a{fill:url(#g);background:url("https://evil.example/p.png")}</style>` +
      `<rect style="fill:url(https://evil.example/x)"/>` +
      `<rect style="fill:red"/>` +
      `<rect style="background:u\\72 l(https://evil.example)"/>` +
      `<rect fill="url(https://evil.example/f.svg#a)"/></svg>`,
  );
  assertInert(out);
  assert.match(out, /<style>\.a\{fill:url\(#g\);background:none\}<\/style>/);
  assert.match(out, /<rect style="fill:none"\/>/);
  assert.match(out, /<rect style="fill:red"\/>/);
  assert.equal((out.match(/<rect\/>/g) ?? []).length, 2);
});

test("escapes text so it stays text when the SVG is inlined into HTML", () => {
  const out = clean(
    `<svg ${NS}><title>&lt;/title&gt;&lt;img src=x onerror=alert(1)&gt;</title></svg>`,
  );
  assert.equal(
    out,
    `<svg ${NS}><title>&lt;/title&gt;&lt;img src=x onerror=alert(1)&gt;</title></svg>`,
  );
});

test("drops comments, the XML declaration and a public DOCTYPE", () => {
  const out = clean(
    `\ufeff<?xml version="1.0" encoding="UTF-8"?>\n<!-- Generator: x -->\n` +
      `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n` +
      `<svg ${NS}><!-- <script>alert(1)</script> --><rect/></svg>`,
  );
  assert.equal(out, `<svg ${NS}><rect/></svg>`);
});

test("adds the SVG namespace when the root lacks it", () => {
  assert.equal(clean("<svg><rect/></svg>"), `<svg ${NS}><rect/></svg>`);
});

test("rejects what is not a well-formed SVG document", () => {
  for (const input of [
    "<html><svg/></html>",
    "<svg><g></svg>",
    `<svg ${NS}/><svg ${NS}/>`,
    `<!DOCTYPE svg [<!ENTITY lol "lol">]><svg ${NS}>&lol;</svg>`,
    `<svg xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></svg>`,
    "plain text",
  ]) {
    assert.throws(() => clean(input), SvgSanitizeError, input);
  }
});
