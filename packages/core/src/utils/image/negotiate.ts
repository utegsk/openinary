/**
 * Output format selection for image transforms.
 *
 * A URL either names its output format (f_webp, f_jpg, ...) or leaves it to
 * the server, which then picks one from the request's Accept header. The two
 * cases have different caching rules: an explicit format gives the same bytes
 * to every client, a negotiated one does not and must be served with
 * `Vary: Accept`. That header only describes the response if Accept is the
 * *only* input to the choice, so the User-Agent is deliberately not consulted.
 */

export type ImageOutputFormat = "avif" | "webp" | "jpeg" | "png" | "gif";

const IMAGE_OUTPUT_FORMATS: ReadonlySet<string> = new Set<ImageOutputFormat>([
  "avif",
  "webp",
  "jpeg",
  "png",
  "gif",
]);

/**
 * The image format an f_ value pins, or undefined when the URL leaves the
 * format to negotiation: no f_ at all, f_auto, or a video format requested on
 * an image source (f_mp4 on a .jpg), which no image encoder can produce.
 */
export function explicitImageFormat(
  format: string | undefined,
): ImageOutputFormat | undefined {
  const normalized = format?.toLowerCase() === "jpg" ? "jpeg" : format?.toLowerCase();
  return normalized && IMAGE_OUTPUT_FORMATS.has(normalized)
    ? (normalized as ImageOutputFormat)
    : undefined;
}

/**
 * Whether the Accept header lists `mediaType` itself with a non-zero q.
 *
 * Wildcards (image/*, *\/*) are not taken as support for a modern format:
 * browsers that cannot decode AVIF or WebP still send them, and a client that
 * really accepts AVIF names it.
 */
function acceptsExactly(accept: string, mediaType: string): boolean {
  return accept.split(",").some((range) => {
    const [type, ...params] = range.split(";").map((part) => part.trim());
    if (type.toLowerCase() !== mediaType) return false;
    const q = params.find((p) => p.toLowerCase().startsWith("q="));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

/**
 * Picks the output format for a URL that does not name one: AVIF, then WebP,
 * when the client lists them, else a baseline every client decodes that keeps
 * what the source can carry: GIF for a GIF (animation), PNG for a source that
 * may have transparency, JPEG for the rest. Without this a transparent logo
 * would be flattened onto black for a client that lists neither.
 */
export function negotiateImageFormat(
  acceptHeader: string | undefined,
  sourceExt: string | undefined,
): ImageOutputFormat {
  const accept = acceptHeader ?? "";
  if (acceptsExactly(accept, "image/avif")) return "avif";
  if (acceptsExactly(accept, "image/webp")) return "webp";
  const ext = sourceExt?.toLowerCase();
  if (ext === "gif") return "gif";
  if (ext && ALPHA_CAPABLE_SOURCES.has(ext)) return "png";
  return "jpeg";
}

const ALPHA_CAPABLE_SOURCES: ReadonlySet<string> = new Set([
  "png",
  "webp",
  "avif",
  "psd",
]);

/**
 * Whether `bytes` are actually encoded as `format`, from their magic numbers.
 *
 * Guards cache hits: an older build could store bytes of one format under
 * another format's cache key (its compression fallback kept the source
 * format). Those entries must be re-encoded, not served under a label that
 * no longer matches.
 */
export function isEncodedAs(bytes: Buffer, format: ImageOutputFormat): boolean {
  const at = (offset: number, text: string) =>
    bytes.length >= offset + text.length &&
    bytes.toString("latin1", offset, offset + text.length) === text;
  switch (format) {
    case "avif":
      return at(4, "ftypavif") || at(4, "ftypavis");
    case "webp":
      return at(0, "RIFF") && at(8, "WEBP");
    case "jpeg":
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "png":
      return bytes.length >= 8 && bytes[0] === 0x89 && at(1, "PNG\r\n\x1a\n");
    case "gif":
      return at(0, "GIF87a") || at(0, "GIF89a");
  }
}
