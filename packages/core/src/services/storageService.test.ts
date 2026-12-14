import { expect, spyOn, test } from "bun:test";
import { Readable } from "node:stream";
import { Client } from "minio";

async function readFixture(stream: Readable, key: string) {
  const config = {
    MINIO_BUCKET: "fixture",
    MINIO_ENDPOINT: "127.0.0.1",
    MINIO_PORT: "9000",
    MINIO_ACCESS_KEY: "fixture-access",
    MINIO_SECRET_KEY: "fixture-secret",
    MINIO_USE_SSL: "false",
  };
  const previous = new Map(
    Object.keys(config).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, config);
  try {
    const { StorageService } = await import("./storageService");
    const service = new StorageService();
    const getObject = spyOn(
      Client.prototype,
      "getObject",
    ).mockResolvedValueOnce(stream);
    try {
      return await service.getObjectAsString(key);
    } finally {
      getObject.mockRestore();
    }
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("decodes UTF-8 characters split across object stream chunks", async () => {
  const text = "ascii é€😀 tail";
  const bytes = Buffer.from(text);
  const chunks = Array.from(bytes, (byte) => Buffer.from([byte]));
  expect(await readFixture(Readable.from(chunks), "split.txt")).toBe(text);
});

test("preserves an empty object", async () => {
  expect(await readFixture(Readable.from([]), "empty.txt")).toBe("");
});

test("rejects when reading an object stream fails", async () => {
  const failure = new Error("fixture read failure");
  const stream = Readable.from(
    (async function* () {
      yield Buffer.from("partial");
      throw failure;
    })(),
  );
  await expect(readFixture(stream, "incomplete.txt")).rejects.toBe(failure);
});
