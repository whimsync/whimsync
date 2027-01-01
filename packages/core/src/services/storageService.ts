import { Client } from "minio";

export class StorageService {
  private client: Client;
  private bucket: string;
  // Signs URLs for clients that reach storage at another address
  private publicClient: Client;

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

    const publicUrl = process.env.MINIO_PUBLIC_URL;
    if (publicUrl) {
      const url = new URL(publicUrl);
      const useSSL = url.protocol === "https:";
      this.publicClient = new Client({
        endPoint: url.hostname,
        port: Number(url.port) || (useSSL ? 443 : 80),
        useSSL,
        accessKey,
        secretKey,
      });
    } else {
      this.publicClient = this.client;
    }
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

      // Decoded only once complete: a multi-byte character may span two chunks
      const chunks: Buffer[] = [];
      for await (const chunk of dataStream) {
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString("utf-8");
    } catch (error) {
      console.error(
        `[StorageService] Error fetching object ${storageKey}:`,
        error,
      );
      throw error;
    }
  }

  /** Uploads a local file, in parts if it is large. */
  async uploadFromPath(
    key: string,
    path: string,
    contentType: string,
  ): Promise<void> {
    // The client would resume an upload that a crash left behind, whose parts
    // are of another file
    for (;;) {
      const left = await this.client.findUploadId(this.bucket, key);
      if (!left) break;
      await this.client.abortMultipartUpload(this.bucket, key, left);
    }
    await this.client.fPutObject(this.bucket, key, path, {
      "Content-Type": contentType,
    });
  }

  /** A URL that downloads an object as `fileName`, for a limited time. */
  async signedDownloadUrl(
    key: string,
    fileName: string,
    seconds: number,
  ): Promise<string> {
    // The region is looked up through the address this service can reach
    const region = await this.client.getBucketRegionAsync(this.bucket);
    this.publicClient.region = region;
    return this.publicClient.presignedGetObject(this.bucket, key, seconds, {
      "response-content-disposition": `attachment; filename="${fileName}"`,
    });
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
