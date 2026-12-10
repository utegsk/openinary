import { test } from "node:test";
import assert from "node:assert/strict";
import { explicitImageFormat, negotiateImageFormat } from "./negotiate";

const CHROME_ACCEPT =
  "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";

test("the best format the Accept header names wins", () => {
  assert.equal(negotiateImageFormat(CHROME_ACCEPT, "jpg"), "avif");
  assert.equal(negotiateImageFormat("image/webp,*/*", "jpg"), "webp");
  assert.equal(negotiateImageFormat("IMAGE/AVIF", "jpg"), "avif");
});

test("wildcards and q=0 are not support for a modern format", () => {
  assert.equal(negotiateImageFormat("image/*,*/*", "jpg"), "jpeg");
  assert.equal(negotiateImageFormat("image/avif;q=0,image/webp", "jpg"), "webp");
  assert.equal(negotiateImageFormat("image/avif;q=0.5", "jpg"), "avif");
});

test("without a modern format the source's baseline is served", () => {
  assert.equal(negotiateImageFormat("image/jpeg", "jpg"), "jpeg");
  assert.equal(negotiateImageFormat(undefined, "jpeg"), "jpeg");
  assert.equal(negotiateImageFormat("image/png", "png"), "png", "keeps transparency");
  assert.equal(negotiateImageFormat(undefined, "webp"), "png", "keeps transparency");
  assert.equal(negotiateImageFormat(undefined, "avif"), "png", "keeps transparency");
  assert.equal(negotiateImageFormat(undefined, "psd"), "png", "keeps transparency");
  assert.equal(negotiateImageFormat(undefined, "svg"), "png", "keeps transparency");
  assert.equal(negotiateImageFormat("*/*", "gif"), "gif", "keeps animation");
});

test("only a concrete image format counts as explicit", () => {
  assert.equal(explicitImageFormat("jpg"), "jpeg");
  assert.equal(explicitImageFormat("AVIF"), "avif");
  assert.equal(explicitImageFormat("webp"), "webp");
  assert.equal(explicitImageFormat("auto"), undefined);
  assert.equal(explicitImageFormat("mp4"), undefined);
  assert.equal(explicitImageFormat(undefined), undefined);
});
