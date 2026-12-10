import { XMLParser, XMLValidator } from "fast-xml-parser";

/**
 * SVG is markup: served inline it can run script on the origin that serves it,
 * and a site that inlines it into its own HTML runs it there too. So an SVG is
 * only stored after it has been parsed and rewritten from a strict subset:
 *
 * - elements: an allowlist of SVG drawing, paint-server, filter, text and
 *   animation elements. Anything else (script, foreignObject, HTML, any
 *   namespaced element) is dropped with its whole subtree.
 * - attributes: event handlers (`on*`), foreign namespaces and anything whose
 *   value is a `javascript:`-style URL are dropped. `href`/`xlink:href` may
 *   only point inside the document (`#id`), plus raster `data:` images on
 *   `<image>`/`<feImage>`. A `<use>` that points anywhere else is removed.
 * - CSS (`<style>`, `style=""` and every presentation attribute such as
 *   `fill` or `mask`): kept only if the only URLs in it are `url(#id)`.
 *   Anything else - `@import`, an outside or unclosed `url(`, `image-set()`,
 *   CSS escapes (which is how `url(` and `@import` get hidden) - drops the
 *   whole stylesheet or attribute. Nothing is cut out and stitched back
 *   together, so removing one piece can never assemble another.
 * - attribute names are checked case-insensitively: inlined into HTML, the
 *   parser lowercases them, so `HREF` and `attributename` are `href` and
 *   `attributeName` there.
 * - `<title>` and `<desc>` keep text only: inlined into HTML their content is
 *   parsed as HTML, where `<image src>` would become a real `<img>`.
 * - SMIL animations that target `href` or an event handler are removed, so
 *   `<set attributeName="href" to="javascript:...">` can't re-add a link.
 * - comments, processing instructions and the DOCTYPE are not carried over;
 *   a DOCTYPE with an internal subset (entity declarations) is rejected.
 *
 * The output is serialised by this module from the parsed tree, with every
 * text and attribute value escaped, so what is stored is exactly what passed
 * these checks - never the input with bits cut out of it.
 */

export const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

/** How far into the file the prolog may run before the `<svg` root. */
export const SVG_SNIFF_BYTES = 4096;

export class SvgSanitizeError extends Error {}

const ALLOWED_ELEMENTS = new Set([
  "svg", "g", "defs", "symbol", "use", "switch", "a", "title", "desc", "metadata",
  "view", "style",
  // shapes
  "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "image",
  // text
  "text", "tspan", "textPath",
  // paint servers, clipping, masking, markers
  "linearGradient", "radialGradient", "stop", "pattern", "clipPath", "mask",
  "marker",
  // filters
  "filter", "feBlend", "feColorMatrix", "feComponentTransfer", "feComposite",
  "feConvolveMatrix", "feDiffuseLighting", "feDisplacementMap",
  "feDistantLight", "feDropShadow", "feFlood", "feFuncA", "feFuncB", "feFuncG",
  "feFuncR", "feGaussianBlur", "feImage", "feMerge", "feMergeNode",
  "feMorphology", "feOffset", "fePointLight", "feSpecularLighting",
  "feSpotLight", "feTile", "feTurbulence",
  // animation (guarded below)
  "animate", "animateMotion", "animateTransform", "set", "mpath",
]);

const ANIMATION_ELEMENTS = new Set([
  "animate", "animateMotion", "animateTransform", "set",
]);

/** Elements whose href may also be an embedded raster image. */
const IMAGE_ELEMENTS = new Set(["image", "feImage"]);

/** The only namespaced attributes kept. Everything else with a prefix goes. */
const ALLOWED_PREFIXED_ATTRS = new Set([
  "xlink:href", "xml:space", "xml:lang", "xmlns:xlink",
]);

const NAME = /^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?$/;
const RASTER_DATA_URI =
  /^data:image\/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/=]*$/i;

/** Whitespace and control characters a browser ignores inside a URL scheme. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
const URL_IGNORED = /[\u0000-\u0020\u007f-\u00a0\u1680\u2000-\u200f\u2028\u2029\u205f\u3000\ufeff]/g;
const DANGEROUS_SCHEME = /(?:javascript|vbscript|livescript):|data:text\/html/i;

/**
 * Whether the document's root element is `<svg>`: skips a BOM, whitespace, the
 * XML declaration, processing instructions, comments and a DOCTYPE without an
 * internal subset, then expects `<svg`. An HTML document, or anything whose
 * prolog does not end within `head`, is not an SVG.
 */
export function isSvgDocument(head: Buffer): boolean {
  let text = head.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let i = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    const rest = text.slice(i, i + 9);
    let end: number;
    if (rest.startsWith("<?")) {
      end = text.indexOf("?>", i);
      if (end === -1) return false;
      i = end + 2;
    } else if (rest.startsWith("<!--")) {
      end = text.indexOf("-->", i + 4);
      if (end === -1) return false;
      i = end + 3;
    } else if (rest.toUpperCase() === "<!DOCTYPE") {
      end = text.indexOf(">", i);
      if (end === -1) return false;
      const doctype = text.slice(i, end);
      // An SVG's DOCTYPE names svg; <!DOCTYPE html> is an HTML page.
      if (!/^<!DOCTYPE\s+svg(?:\s|$)/i.test(doctype)) return false;
      // An internal subset declares entities: billion laughs, external
      // entity loads. No legitimate SVG needs one.
      if (doctype.includes("[")) return false;
      i = end + 1;
    } else {
      break;
    }
  }
  return /^<svg[\s/>]/.test(text.slice(i, i + 5));
}

/** Decodes the five XML entities and numeric references; leaves others raw. */
function decodeEntities(value: string): string {
  return value.replace(
    /&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi,
    (match, hex: string, dec: string, named: string) => {
      if (named) {
        return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[
          named.toLowerCase() as "amp"
        ];
      }
      const code = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
      // Not a valid XML character: keep the reference as text, escaped later.
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
        return match;
      }
      return String.fromCodePoint(code);
    },
  );
}

const escapeText = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const escapeAttr = (value: string): string =>
  escapeText(value).replace(/"/g, "&quot;");

/**
 * An href as the URL parser reads it: leading and trailing C0 controls and
 * spaces trimmed, tabs and newlines removed anywhere. Nothing else - a
 * U+2000 in front of `#x` makes it a relative URL, not a fragment.
 */
function hrefTarget(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 0x20) start++;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end--;
  return raw.slice(start, end).replace(/[\t\n\r]/g, "");
}

/** Only for spotting a dangerous scheme: strips everything a browser might. */
const schemeProbe = (raw: string): string => raw.replace(URL_IGNORED, "");

/**
 * `url(#id)` - a reference inside the document, quoted or not. Each part is a
 * single character class, so matching is linear on any input.
 */
// CSS whitespace is ASCII only: `url(\u00a0#x)` is a relative URL, not a
// fragment, so \s (which includes NBSP, U+2028, U+FEFF) must not be used. A
// quoted form can't span a newline either - CSS ends the string there.
const LOCAL_URL =
  /url\([ \t\n\r\f]*(?:#[^ \t\n\r\f'"()\\]*|'#[^'()\\\n\r\f]*'|"#[^"()\\\n\r\f]*")[ \t\n\r\f]*\)/gi;

/**
 * CSS functions an SVG has a use for. Anything else is refused, so a URL-taking
 * function added to CSS later (src(), image(), ...) can't slip through a
 * blocklist. Also checked on presentation attributes, hence the transforms.
 */
const CSS_FUNCTIONS = new Set([
  "rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch",
  "color-mix", "calc", "min", "max", "clamp", "var",
  "translate", "translatex", "translatey", "translate3d", "rotate", "rotatex",
  "rotatey", "rotatez", "rotate3d", "scale", "scalex", "scaley", "scale3d",
  "skew", "skewx", "skewy", "matrix", "matrix3d", "perspective",
  "cubic-bezier", "steps", "linear",
  "blur", "brightness", "contrast", "drop-shadow", "grayscale", "hue-rotate",
  "invert", "opacity", "saturate", "sepia",
  "linear-gradient", "radial-gradient", "conic-gradient",
  "repeating-linear-gradient", "repeating-radial-gradient",
  "repeating-conic-gradient", "not", "is", "where", "nth-child",
  "nth-of-type", "nth-last-child", "nth-last-of-type",
]);

/** Anything in CSS that can load, run or hide something. */
const CSS_UNSAFE =
  /\\|url\s*\(|@import|image-set\s*\(|\bimage\s*\(|cross-fade\s*\(|\belement\s*\(|expression\s*\(|-moz-binding|behavior\s*:/i;

/**
 * Whether CSS (a stylesheet, a declaration list or a presentation attribute
 * value) can neither load anything from outside the document nor run script.
 * Unsafe CSS is never repaired, only refused.
 */
function isSafeCss(css: string): boolean {
  if (DANGEROUS_SCHEME.test(schemeProbe(css))) return false;
  const rest = css.replace(LOCAL_URL, "");
  if (CSS_UNSAFE.test(rest)) return false;
  // The lookbehind anchors each match at the start of a name, which keeps
  // this linear on a long run of name characters with no "(".
  for (const m of rest.matchAll(/(?<![\w-])([A-Za-z_-][\w-]*)\(/g)) {
    if (!CSS_FUNCTIONS.has(m[1].toLowerCase())) return false;
  }
  return true;
}

type XmlNode = Record<string, unknown> & { ":@"?: Record<string, string> };

const parser = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: "",
  allowBooleanAttributes: false,
  parseAttributeValue: false,
  parseTagValue: false,
  trimValues: false,
  // Entities are decoded here, not by the parser, so that numeric references
  // (javascript&#58;) are seen decoded by every check below.
  processEntities: false,
  htmlEntities: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
  commentPropName: "#comment",
  cdataPropName: "#cdata",
});

const tagOf = (node: XmlNode): string | undefined =>
  Object.keys(node).find((k) => k !== ":@");

class Serializer {
  usesXlink = false;

  /** Text content of a node list (text and CDATA), decoded. */
  private textOf(children: XmlNode[]): string {
    return children
      .map((child) => {
        const tag = tagOf(child);
        if (tag === "#text") return decodeEntities(String(child[tag]));
        if (tag === "#cdata") return this.textOf(child[tag] as XmlNode[]);
        return "";
      })
      .join("");
  }

  nodes(children: XmlNode[]): string {
    return children.map((child) => this.node(child)).join("");
  }

  node(node: XmlNode): string {
    const tag = tagOf(node);
    if (!tag || tag === "#comment") return "";
    if (tag === "#text") return escapeText(decodeEntities(String(node[tag])));
    if (tag === "#cdata") return escapeText(this.textOf(node[tag] as XmlNode[]));
    return this.element(tag, (node[":@"] ?? {}) as Record<string, string>, node[tag] as XmlNode[]);
  }

  element(
    tag: string,
    rawAttrs: Record<string, string>,
    children: XmlNode[],
    isRoot = false,
  ): string {
    if (!ALLOWED_ELEMENTS.has(tag)) return "";

    const attrs = new Map<string, string>();
    for (const [name, raw] of Object.entries(rawAttrs)) {
      attrs.set(name, decodeEntities(String(raw)));
    }
    // Lowercased names: what an HTML parser sees when the SVG is inlined.
    const lowered = [...attrs].map(([n, v]) => [n.toLowerCase(), v] as const);

    // A default-namespace switch turns everything below into HTML or MathML.
    if (lowered.some(([n, v]) => n === "xmlns" && v !== SVG_NS)) return "";

    if (ANIMATION_ELEMENTS.has(tag)) {
      for (const [n, v] of lowered) {
        if (n !== "attributename") continue;
        const target = v.trim().toLowerCase();
        if (/^(?:xlink:)?href$/.test(target) || target.startsWith("on")) return "";
        if (target === "style" || target === "src") return "";
      }
    }

    const kept: [string, string][] = [];
    for (const [name, value] of attrs) {
      const safe = this.attribute(tag, name, value);
      if (safe === "drop-element") return "";
      if (safe !== null) kept.push([name, safe]);
    }

    let body: string;
    if (tag === "style") {
      const css = this.textOf(children);
      if (!isSafeCss(css)) return "";
      body = escapeText(css);
    } else if (tag === "title" || tag === "desc") {
      // HTML integration points: inlined, their content is parsed as HTML.
      body = escapeText(this.textOf(children));
    } else {
      body = this.nodes(children);
    }

    if (isRoot) {
      if (!kept.some(([n]) => n === "xmlns")) kept.unshift(["xmlns", SVG_NS]);
      if (this.usesXlink && !kept.some(([n]) => n === "xmlns:xlink")) {
        kept.push(["xmlns:xlink", XLINK_NS]);
      }
    }

    const open = `<${tag}${kept.map(([n, v]) => ` ${n}="${escapeAttr(v)}"`).join("")}`;
    return body ? `${open}>${body}</${tag}>` : `${open}/>`;
  }

  /** The value to keep, null to drop the attribute, or "drop-element". */
  attribute(tag: string, name: string, value: string): string | null | "drop-element" {
    if (!NAME.test(name)) return null;
    const lower = name.toLowerCase();
    if (lower.startsWith("on")) return null;
    if (name.includes(":") && !ALLOWED_PREFIXED_ATTRS.has(name)) return null;
    if (name === "xmlns:xlink" && value !== XLINK_NS) return null;
    // Not SVG, but a URL to an HTML parser (<image src> becomes <img src>).
    if (lower === "src" || lower === "srcset" || lower === "xml:base") return null;

    if (lower === "href" || lower === "xlink:href") {
      // Only the canonical spelling is kept: `HREF` is a different, inert
      // attribute in XML, but `href` to an HTML parser.
      if (name !== "href" && name !== "xlink:href") return null;
      const target = hrefTarget(value);
      const ok =
        (target.startsWith("#") && !DANGEROUS_SCHEME.test(schemeProbe(value))) ||
        (IMAGE_ELEMENTS.has(tag) && RASTER_DATA_URI.test(target));
      if (!ok) return tag === "use" ? "drop-element" : null;
      if (name === "xlink:href") this.usesXlink = true;
      return value;
    }

    // Every other value may be CSS: style, and presentation attributes such
    // as fill, mask, filter or clip-path, which take url().
    return isSafeCss(value) ? value : null;
  }
}

/**
 * Parses an SVG and returns a rewritten copy that keeps only the safe subset
 * described at the top of this file. Throws SvgSanitizeError when the input is
 * not a well-formed SVG document - it is never stored half-cleaned.
 */
export function sanitizeSvg(input: Buffer): Buffer {
  let text = input.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  if (!isSvgDocument(Buffer.from(text.slice(0, SVG_SNIFF_BYTES)))) {
    throw new SvgSanitizeError("Not an SVG document");
  }
  if (/<!ENTITY/i.test(text)) {
    throw new SvgSanitizeError("SVG declares entities");
  }
  const valid = XMLValidator.validate(text, { allowBooleanAttributes: false });
  if (valid !== true) {
    throw new SvgSanitizeError(`SVG is not well-formed XML: ${valid.err.msg}`);
  }

  const roots = (parser.parse(text) as XmlNode[]).filter((node) => {
    const tag = tagOf(node);
    if (tag === "#comment") return false;
    if (tag === "#text") return String(node[tag]).trim() !== "";
    return true;
  });
  const root = roots[0];
  if (roots.length !== 1 || tagOf(root) !== "svg") {
    throw new SvgSanitizeError("SVG must have a single <svg> root element");
  }

  const serializer = new Serializer();
  const out = serializer.element(
    "svg",
    (root[":@"] ?? {}) as Record<string, string>,
    root.svg as XmlNode[],
    true,
  );
  if (!out) throw new SvgSanitizeError("SVG root element was rejected");
  return Buffer.from(out, "utf8");
}
