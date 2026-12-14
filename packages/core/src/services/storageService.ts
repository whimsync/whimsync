import { Client } from "minio";

export class StorageService {
  private client: Client;
  private bucket: string;

  constructor() {
    const bucket = process.env.MINIO_BUCKET;
    const endPoint = process.env.MINIO_ENDPOINT;
    const port = process.env.MINIO_PORT;
    const accessKey = process.env.MINIO_ACCESS_KEY;
    const secretKey = process.env.MINIO_SECRET_KEY;

    if (!bucket || !endPoint || !port || !accessKey || !secretKey) {
      throw new Error("Missing required MinIO environment variables");
    }

    this.bucket = bucket;
    this.client = new Client({
      endPoint,
      port: Number(port),
      useSSL: process.env.MINIO_USE_SSL === "true",
      accessKey,
      secretKey,
    });
  }

  /** Object storage prefix holding every artifact of one ingestion. */
  static ingestionPrefix(scope: {
    orgId: string;
    workspaceId: string;
    ingestionId: string;
  }): string {
    return `uploads/${scope.orgId}/${scope.workspaceId}/${scope.ingestionId}/`;
  }

  /**
   * Uploads a raw ingestion file to MinIO / S3 and returns the object key
   * (`uploads/{orgId}/{workspaceId}/{ingestionId}/raw.{ext}`).
   */
  async uploadFile(
    buffer: Buffer | ArrayBuffer,
    originalName: string,
    scope: {
      orgId: string;
      workspaceId: string;
      ingestionId: string;
    },
  ): Promise<string> {
    const ext = originalName.split(".").pop() || "bin";
    const storageKey = `${StorageService.ingestionPrefix(scope)}raw.${ext}`;

    const fileBuffer = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

    await this.client.putObject(this.bucket, storageKey, fileBuffer);

    return storageKey;
  }

  /**
   * Fetches an object from MinIO / S3 and returns its contents as a UTF-8 string.
   */
  async getObjectAsString(storageKey: string): Promise<string> {
    try {
      const dataStream = await this.client.getObject(this.bucket, storageKey);
      // Decode at the stream boundary so a UTF-8 character can span chunks.
      dataStream.setEncoding("utf8");

      return new Promise((resolve, reject) => {
        let data = "";
        dataStream.on("data", (chunk: string) => {
          data += chunk;
        });
        dataStream.on("end", () => {
          resolve(data);
        });
        dataStream.on("error", (err: Error) => {
          reject(err);
        });
      });
    } catch (error) {
      console.error(
        `[StorageService] Error fetching object ${storageKey}:`,
        error,
      );
      throw error;
    }
  }

  /** Lists every object key under `prefix` (recursively). */
  async listKeys(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    const stream = this.client.listObjectsV2(this.bucket, prefix, true);
    for await (const item of stream) {
      if (item.name) {
        keys.push(item.name);
      }
    }
    return keys;
  }

  /**
   * Streams every object under `prefix` (recursively, in key order) with its
   * last-modified time, without loading the whole listing into memory.
   */
  async *listObjects(
    prefix: string,
  ): AsyncGenerator<{ key: string; lastModified: Date }> {
    const stream = this.client.listObjectsV2(this.bucket, prefix, true);
    for await (const item of stream) {
      if (item.name) {
        yield { key: item.name, lastModified: item.lastModified };
      }
    }
  }

  /** Deletes objects by key. Missing keys are not an error. */
  async deleteObjects(keys: string[]): Promise<void> {
    if (keys.length > 0) {
      await this.client.removeObjects(this.bucket, keys);
    }
  }
}

export const storageService = new StorageService();
