import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { TransformService } from "./transform.service";
import { createVideoStatusRoute } from "../routes/video-status";

const fakeStorage = (): any => ({
  existsOriginal: async () => true,
  exists: async () => false, // cloud cache always misses
  downloadOriginalStream: async () => ({
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0, 1, 2]));
        controller.close();
      },
    }),
    contentLength: 3,
  }),
});

const fakeQueue = (job?: unknown): any => ({
  getJobByPath: () => job,
  addJob: async () => "job-1",
  getStore: () => ({ updateJobStatus: () => {} }),
});

test("a bare video URL serves the original and queues nothing", async () => {
  const queue = fakeQueue();
  let queued = false;
  queue.addJob = async () => {
    queued = true;
    return "job-1";
  };
  const service = new TransformService(fakeStorage(), queue);

  const result = await service.transform({
    path: "/t/clip.mp4",
    context: {} as any,
  });

  assert.equal(queued, false);
  assert.ok(result.stream, "original should be streamed");
  assert.equal(result.status, undefined);
  assert.equal(result.contentType, "video/mp4");
});

test("a pending video transform answers 202 instead of the original", async () => {
  const service = new TransformService(
    fakeStorage(),
    fakeQueue({ id: "j1", status: "processing" }),
  );

  const result = await service.transform({
    path: "/t/w_640,q_80/clip.mp4",
    context: {} as any,
  });

  assert.equal(result.status, 202);
  assert.equal(result.stream, undefined, "must not fall back to the original");
  assert.equal(JSON.parse(result.buffer!.toString()).status, "processing");
});

test("the 202 status URL resolves to the job the transform queued", async () => {
  const lookups: Array<{ filePath: string; params: any }> = [];
  const queue = fakeQueue({ id: "j1", status: "processing" });
  queue.getJobByPath = (filePath: string, params: any) => {
    lookups.push({ filePath, params });
    return { id: "j1", status: "processing", progress: 42 };
  };

  const service = new TransformService(fakeStorage(), queue);
  const { statusUrl } = JSON.parse(
    (
      await service.transform({
        path: "/t/w_640,q_80/videos/clip.mp4",
            context: {} as any,
      })
    ).buffer!.toString(),
  );

  const app = new Hono().route(
    "/video-status",
    createVideoStatusRoute({ storage: null, queue } as any),
  );
  const response = await app.request(statusUrl);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "processing",
    progress: 42,
  });
  // Same key the transform used: the transformation segment is params, not path
  assert.deepEqual(lookups.at(-1), {
    filePath: "videos/clip.mp4",
    params: { width: "640", quality: "80" },
  });
});

test("a cached video→image transform is served as an image, not video/mp4", async () => {
  const storage = fakeStorage();
  storage.exists = async () => true; // cloud cache hit
  storage.download = async () => Buffer.from("avif-bytes");
  const service = new TransformService(storage, fakeQueue());

  const image = await service.transform({
    path: "/t/f_avif/clip.mp4",
    context: {} as any,
  });
  assert.equal(image.contentType, "image/avif");

  const video = await service.transform({
    path: "/t/w_640,q_80/clip.mp4",
    context: {} as any,
  });
  assert.equal(video.contentType, "video/mp4");
});

test("q_auto opts a video into transformation", async () => {
  const service = new TransformService(fakeStorage(), fakeQueue());

  const result = await service.transform({
    path: "/t/q_auto/clip.mp4",
    context: {} as any,
  });

  assert.equal(result.status, 202);
  assert.equal(result.stream, undefined);
});

test("a bare audio/3D URL streams the original with its real content-type", async () => {
  const service = new TransformService(fakeStorage(), fakeQueue());

  const glb = await service.transform({
    path: "/t/models/duck.glb",
    context: {} as any,
  });
  assert.ok(glb.stream, "glb original should be streamed");
  assert.equal(glb.contentType, "model/gltf-binary");

  const wav = await service.transform({
    path: "/t/audio/sfx.wav",
    context: {} as any,
  });
  assert.ok(wav.stream, "wav original should be streamed");
  assert.equal(wav.contentType, "audio/wav");

  const pdf = await service.transform({
    path: "/t/docs/contract.pdf",
    context: {} as any,
  });
  assert.ok(pdf.stream, "pdf original should be streamed");
  assert.equal(pdf.contentType, "application/pdf");
});

test("transform params on a non-transformable type 400 instead of serving or erroring", async () => {
  const service = new TransformService(fakeStorage(), fakeQueue());

  const result = await service.transform({
    path: "/t/w_500/audio/sfx.wav",
    context: {} as any,
  });

  assert.equal(result.status, 400);
  assert.equal(result.stream, undefined, "must not fall back to the original");
  assert.match(result.buffer!.toString(), /audio\/sfx\.wav/);
});

test("a bare svg URL streams the stored original; transform params rasterise it", async () => {
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20">' +
      '<rect width="40" height="20" fill="#c00"/></svg>',
  );
  const storage = {
    ...fakeStorage(),
    downloadOriginal: async () => svg,
    upload: async () => {},
  };
  const service = new TransformService(storage, fakeQueue());

  // The original, not an auto-picked raster format: a bare image URL would
  // get one, an svg must not.
  const original = await service.transform({
    path: "/t/brand/logo.svg",
    acceptHeader: "image/avif,image/webp,*/*",
    context: {} as any,
  });
  assert.ok(original.stream, "svg original should be streamed");
  assert.equal(original.contentType, "image/svg+xml");

  const raster = await service.transform({
    path: "/t/w_20,f_png/brand/logo.svg",
    context: {} as any,
  });
  assert.equal(raster.status, undefined);
  assert.equal(raster.contentType, "image/png");
  const sharp = (await import("sharp")).default;
  const meta = await sharp(raster.buffer!).metadata();
  assert.equal(meta.format, "png");
  assert.equal(meta.width, 20);
});

test("a cached rasterised svg is labelled with its raster type", async () => {
  const storage = fakeStorage();
  storage.exists = async () => true; // cloud cache hit
  // PNG signature: a cached entry is only served if its bytes match its key
  storage.download = async () =>
    Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.alloc(32)]);
  const service = new TransformService(storage, fakeQueue());

  const result = await service.transform({
    path: "/t/w_20,f_png/brand/logo.svg",
    context: {} as any,
  });
  // not "", which the route would turn into image/svg+xml from the extension
  assert.equal(result.contentType, "image/png");
});

test("a cached f_auto svg variant is labelled by its negotiated format", async () => {
  const storage = fakeStorage();
  storage.exists = async () => true; // cloud cache hit
  storage.download = async () =>
    Buffer.concat([Buffer.from("RIFF\0\0\0\0WEBP", "latin1"), Buffer.alloc(32)]);
  const service = new TransformService(storage, fakeQueue());

  const result = await service.transform({
    path: "/t/w_20,f_auto/brand/logo.svg",
    acceptHeader: "image/webp,*/*",
    context: {} as any,
  });
  assert.equal(result.contentType, "image/webp");
  assert.equal(result.headers.Vary, "Accept");
});

test("a cache hit on a type that can't be transformed still answers 400", async () => {
  for (const path of ["/t/w_20/docs/manual.pdf", "/t/w_20/fonts/brand.woff2"]) {
    const storage = fakeStorage();
    storage.exists = async () => true; // forced cloud cache hit
    storage.download = async () => Buffer.from("cached-bytes");
    const service = new TransformService(storage, fakeQueue());

    const result = await service.transform({ path, context: {} as any });
    assert.equal(result.status, 400, path);
    assert.equal(result.contentType, "text/plain", path);
    assert.equal(result.headers.Vary, undefined, path);
  }
});
