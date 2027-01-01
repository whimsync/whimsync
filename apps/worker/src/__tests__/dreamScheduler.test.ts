import { describe, expect, test } from "bun:test";
import {
  type ChunkingJobData,
  type ConsolidationJobData,
  consolidationJobId,
  DEFAULT_DREAMING_CONFIG,
} from "@whimsync/core";
import { DelayedError, type JobsOptions } from "bullmq";
import {
  type ChunkerRepoLike,
  handleChunkingJob,
} from "../services/chunkingHandler";
import { handleConsolidationJob } from "../services/consolidationHandler";
import type { PendingDreamStats } from "../services/dreamProgress";
import {
  type ConsolidationQueueLike,
  computeScheduleDelayMs,
  type ScheduledJobLike,
  scheduleConsolidation,
} from "../services/dreamScheduler";
import {
  acquireSourceLock,
  type SourceLockRedis,
} from "../services/sourceLock";

interface FakeJob extends ScheduledJobLike {
  id: string;
  state: string;
  delay: number;
  opts?: JobsOptions;
  promoted: boolean;
}

class FakeConsolidationQueue implements ConsolidationQueueLike {
  jobs = new Map<string, FakeJob>();
  dedup = new Map<string, string>();
  seq = 0;

  async add(_name: string, data: ConsolidationJobData, opts?: JobsOptions) {
    const dedupId = opts?.deduplication?.id;
    if (dedupId) {
      const existingId = this.dedup.get(dedupId);
      const existing = existingId ? this.jobs.get(existingId) : undefined;
      if (existing) {
        if (existing.state === "delayed" && opts?.deduplication?.replace) {
          existing.data = data;
          existing.delay = opts.delay ?? 0;
          existing.opts = opts;
          return existing;
        }
        return existing;
      }
    }

    const id = `job-${++this.seq}`;
    const delay = opts?.delay ?? 0;
    const job: FakeJob = {
      id,
      data,
      state: delay > 0 ? "delayed" : "waiting",
      delay,
      opts,
      promoted: false,
      getState: async () => job.state,
      promote: async () => {
        if (job.state !== "delayed") {
          throw new Error(`Job ${job.id} is not in the delayed state`);
        }
        job.state = "waiting";
        job.delay = 0;
        job.promoted = true;
      },
      updateData: async (next) => {
        job.data = next;
      },
    };
    this.jobs.set(id, job);
    if (dedupId) this.dedup.set(dedupId, id);
    return job;
  }

  async getDeduplicationJobId(id: string) {
    return this.dedup.get(id) ?? null;
  }

  async getJob(jobId: string) {
    return this.jobs.get(jobId);
  }

  async removeDeduplicationKey(id: string) {
    return this.dedup.delete(id) ? 1 : 0;
  }
}

class FakeRedis implements SourceLockRedis {
  locks = new Map<string, string>();

  async set(
    key: string,
    value: string,
    _pxToken: "PX",
    _ttlMs: number,
    _nxToken: "NX",
  ) {
    if (this.locks.has(key)) return null;
    this.locks.set(key, value);
    return "OK";
  }

  async eval(
    script: string,
    _numKeys: number,
    key: string,
    ...args: (string | number)[]
  ) {
    const token = String(args[0]);
    if (this.locks.get(key) !== token) return 0;
    if (script.includes("del")) {
      this.locks.delete(key);
      return 1;
    }
    return 1;
  }
}

const schedule = DEFAULT_DREAMING_CONFIG.schedule;
const NOW = new Date("2026-12-11T01:00:00.000Z");

describe("computeScheduleDelayMs", () => {
  test("returns inactivityDelayMs for small fresh buffers", () => {
    expect(
      computeScheduleDelayMs(
        {
          mode: "dynamic",
          pending: { count: 4, oldestPendingAt: NOW },
          now: NOW,
        },
        schedule,
      ),
    ).toBe(180_000);
  });

  test("clamps delay by maxWaitMs from oldest pending chunk to prevent starvation", () => {
    const fourteenMinAgo = new Date(NOW.getTime() - 14 * 60_000);
    expect(
      computeScheduleDelayMs(
        {
          mode: "dynamic",
          pending: {
            count: 4,
            oldestPendingAt: fourteenMinAgo,
          },
          now: NOW,
        },
        schedule,
      ),
    ).toBe(60_000);

    const sixteenMinAgo = new Date(NOW.getTime() - 16 * 60_000);
    expect(
      computeScheduleDelayMs(
        {
          mode: "dynamic",
          pending: {
            count: 4,
            oldestPendingAt: sixteenMinAgo,
          },
          now: NOW,
        },
        schedule,
      ),
    ).toBe(0);
  });

  test("flushes immediately at chunk threshold or instant mode", () => {
    expect(
      computeScheduleDelayMs(
        {
          mode: "dynamic",
          pending: { count: 15, oldestPendingAt: NOW },
          now: NOW,
        },
        schedule,
      ),
    ).toBe(0);

    expect(
      computeScheduleDelayMs(
        {
          mode: "instant",
          pending: { count: 1, oldestPendingAt: NOW },
          now: NOW,
        },
        schedule,
      ),
    ).toBe(0);
  });
});

describe("scheduleConsolidation", () => {
  test("isolates debounce per (workspaceId, sourceId) and skips empty sources", async () => {
    const queue = new FakeConsolidationQueue();
    const queued: string[] = [];

    const empty = await scheduleConsolidation(
      queue,
      { orgId: "o1", workspaceId: "ws1", sourceId: "src0", mode: "dynamic" },
      schedule,
      {
        getPendingStats: async () => ({
          count: 0,
          oldestPendingAt: null,
          hasInstant: false,
        }),
        markQueued: async (id) => {
          queued.push(id);
        },
      },
    );
    expect(empty).toEqual({ delayMs: 0, scheduled: false });
    expect(queue.jobs.size).toBe(0);

    const r1 = await scheduleConsolidation(
      queue,
      {
        orgId: "o1",
        workspaceId: "ws1",
        sourceId: "src1",
        ingestionId: "ing1",
        mode: "dynamic",
      },
      schedule,
      {
        now: NOW,
        getPendingStats: async () => ({
          count: 4,
          oldestPendingAt: NOW,
          hasInstant: false,
        }),
        markQueued: async (id) => {
          queued.push(id);
        },
      },
    );
    const r2 = await scheduleConsolidation(
      queue,
      {
        orgId: "o1",
        workspaceId: "ws1",
        sourceId: "src2",
        ingestionId: "ing2",
        mode: "dynamic",
      },
      schedule,
      {
        now: NOW,
        getPendingStats: async () => ({
          count: 11,
          oldestPendingAt: NOW,
          hasInstant: false,
        }),
        markQueued: async (id) => {
          queued.push(id);
        },
      },
    );

    expect(r1.delayMs).toBe(180_000);
    expect(r2.delayMs).toBe(180_000);
    expect(queue.jobs.size).toBe(2);
    expect(queue.dedup.has(consolidationJobId("ws1", "src1"))).toBe(true);
    expect(queue.dedup.has(consolidationJobId("ws1", "src2"))).toBe(true);
    expect(queued).toEqual(["ing1", "ing2"]);
  });

  test("promotes an existing delayed job when threshold is crossed or mode is instant", async () => {
    const queue = new FakeConsolidationQueue();
    let stats: PendingDreamStats = {
      count: 4,
      oldestPendingAt: NOW,
      hasInstant: false,
    };
    const deps = {
      now: NOW,
      getPendingStats: async () => stats,
      markQueued: async () => {},
    };

    await scheduleConsolidation(
      queue,
      {
        orgId: "o1",
        workspaceId: "ws1",
        sourceId: "src1",
        ingestionId: "ing1",
        mode: "dynamic",
      },
      schedule,
      deps,
    );
    expect(queue.jobs.size).toBe(1);
    const firstJob = [...queue.jobs.values()][0];
    expect(firstJob?.state).toBe("delayed");

    stats = {
      count: 15,
      oldestPendingAt: NOW,
      hasInstant: false,
    };
    const flushed = await scheduleConsolidation(
      queue,
      {
        orgId: "o1",
        workspaceId: "ws1",
        sourceId: "src1",
        ingestionId: "ing2",
        mode: "dynamic",
      },
      schedule,
      deps,
    );

    expect(flushed).toEqual({ delayMs: 0, scheduled: true });
    expect(queue.jobs.size).toBe(1);
    expect(firstJob?.promoted).toBe(true);
    expect(firstJob?.state).toBe("waiting");
  });

  test("does not create a duplicate job when one is already active", async () => {
    const queue = new FakeConsolidationQueue();
    await queue.add(
      "consolidate",
      { orgId: "o1", workspaceId: "ws1", sourceId: "src1", mode: "instant" },
      { deduplication: { id: consolidationJobId("ws1", "src1") } },
    );
    const activeJob = [...queue.jobs.values()][0];
    if (activeJob) activeJob.state = "active";

    await scheduleConsolidation(
      queue,
      { orgId: "o1", workspaceId: "ws1", sourceId: "src1", mode: "instant" },
      schedule,
      {
        now: NOW,
        getPendingStats: async () => ({
          count: 1,
          oldestPendingAt: NOW,
          hasInstant: true,
        }),
        markQueued: async () => {},
      },
    );

    expect(queue.jobs.size).toBe(1);
  });

  test("clears stale completed deduplication keys before scheduling a new delayed job", async () => {
    const queue = new FakeConsolidationQueue();
    const dedupId = consolidationJobId("ws1", "src1");
    await queue.add(
      "consolidate",
      { orgId: "o1", workspaceId: "ws1", sourceId: "src1", mode: "instant" },
      { deduplication: { id: dedupId } },
    );
    const doneJob = [...queue.jobs.values()][0];
    if (doneJob) doneJob.state = "completed";

    await scheduleConsolidation(
      queue,
      { orgId: "o1", workspaceId: "ws1", sourceId: "src1", mode: "dynamic" },
      schedule,
      {
        now: NOW,
        getPendingStats: async () => ({
          count: 2,
          oldestPendingAt: NOW,
          hasInstant: false,
        }),
        markQueued: async () => {},
      },
    );

    expect(queue.jobs.size).toBe(2);
    const nextJob = queue.jobs.get(queue.dedup.get(dedupId) ?? "");
    expect(nextJob?.state).toBe("delayed");
    expect(nextJob?.delay).toBe(180_000);
  });
});

describe("acquireSourceLock and handleConsolidationJob", () => {
  test("serializes per source via Redis lease and delays contended jobs without running", async () => {
    const redis = new FakeRedis();
    const releaseA = await acquireSourceLock(redis, "ws1", "src1", 300_000);
    expect(releaseA).not.toBeNull();
    expect(await acquireSourceLock(redis, "ws1", "src1", 300_000)).toBeNull();
    const releaseOther = await acquireSourceLock(redis, "ws1", "src2", 300_000);
    expect(releaseOther).not.toBeNull();

    const queue = new FakeConsolidationQueue();
    let movedToDelay = 0;
    let ran = false;

    await expect(
      handleConsolidationJob(
        {
          id: "job-contended",
          data: {
            orgId: "o1",
            workspaceId: "ws1",
            sourceId: "src1",
            mode: "instant",
          },
          attemptsMade: 0,
          opts: { attempts: 3 },
          moveToDelayed: async () => {
            movedToDelay++;
          },
        },
        "lock-token",
        {
          acquireLock: (ws, src, ttl) => acquireSourceLock(redis, ws, src, ttl),
          run: async () => {
            ran = true;
            return {
              claimed: 0,
              filtered: 0,
              units: 0,
              committedUnits: 0,
              failedUnits: 0,
              outcome: null,
            };
          },
          getPendingStats: async () => ({
            count: 0,
            oldestPendingAt: null,
            hasInstant: false,
          }),
          schedule: scheduleConsolidation,
          queue,
          config: DEFAULT_DREAMING_CONFIG,
        },
      ),
    ).rejects.toBeInstanceOf(DelayedError);

    expect(movedToDelay).toBe(1);
    expect(ran).toBe(false);

    await releaseA?.();
    await releaseOther?.();
    expect(redis.locks.size).toBe(0);
  });

  test("reschedules mid-run dynamic chunks as dynamic even when the completed run was instant", async () => {
    const redis = new FakeRedis();
    const queue = new FakeConsolidationQueue();
    const dedupId = consolidationJobId("ws1", "src1");
    await queue.add(
      "consolidate",
      { orgId: "o1", workspaceId: "ws1", sourceId: "src1", mode: "instant" },
      { deduplication: { id: dedupId } },
    );
    const activeJob = [...queue.jobs.values()][0] as FakeJob;
    activeJob.state = "active";

    const scheduledModes: string[] = [];

    await handleConsolidationJob(
      {
        id: activeJob.id,
        data: activeJob.data,
        attemptsMade: 0,
        opts: { attempts: 3 },
        moveToDelayed: async () => {},
      },
      "tok",
      {
        acquireLock: (ws, src, ttl) => acquireSourceLock(redis, ws, src, ttl),
        run: async () => ({
          claimed: 1,
          filtered: 0,
          units: 1,
          committedUnits: 1,
          failedUnits: 0,
          outcome: null,
        }),
        getPendingStats: async () => ({
          count: 2,
          oldestPendingAt: NOW,
          hasInstant: false,
        }),
        schedule: async (q, d, s, deps) => {
          scheduledModes.push(d.mode);
          return scheduleConsolidation(q, d, s, {
            ...deps,
            now: NOW,
            markQueued: async () => {},
          });
        },
        queue,
        config: DEFAULT_DREAMING_CONFIG,
      },
    );

    expect(scheduledModes).toEqual(["dynamic"]);
    const nextJob = queue.jobs.get(queue.dedup.get(dedupId) ?? "");
    expect(nextJob?.state).toBe("delayed");
    expect(nextJob?.data.mode).toBe("dynamic");
    expect(redis.locks.size).toBe(0);
  });

  test("preserves a newer job's deduplication key when rescheduling", async () => {
    const redis = new FakeRedis();
    const queue = new FakeConsolidationQueue();
    const dedupId = consolidationJobId("ws1", "src1");
    await queue.add(
      "consolidate",
      { orgId: "o1", workspaceId: "ws1", sourceId: "src1", mode: "dynamic" },
      { delay: 180_000, deduplication: { id: dedupId } },
    );
    const newerJob = [...queue.jobs.values()][0] as FakeJob;

    await handleConsolidationJob(
      {
        id: "older-job-id",
        data: {
          orgId: "o1",
          workspaceId: "ws1",
          sourceId: "src1",
          mode: "dynamic",
        },
        attemptsMade: 0,
        opts: { attempts: 3 },
        moveToDelayed: async () => {},
      },
      "tok",
      {
        acquireLock: (ws, src, ttl) => acquireSourceLock(redis, ws, src, ttl),
        run: async () => ({
          claimed: 1,
          filtered: 0,
          units: 1,
          committedUnits: 1,
          failedUnits: 0,
          outcome: null,
        }),
        getPendingStats: async () => ({
          count: 1,
          oldestPendingAt: NOW,
          hasInstant: false,
        }),
        schedule: async (q, d, s, deps) =>
          scheduleConsolidation(q, d, s, {
            ...deps,
            now: NOW,
            markQueued: async () => {},
          }),
        queue,
        config: DEFAULT_DREAMING_CONFIG,
      },
    );

    expect(queue.dedup.get(dedupId)).toBe(newerJob.id);
    expect(queue.jobs.size).toBe(1);
  });
});

describe("handleChunkingJob post-commit retry idempotency", () => {
  const baseJob: ChunkingJobData = {
    orgId: "o1",
    workspaceId: "ws1",
    sourceId: "src1",
    ingestionId: "ing1",
    sourceType: "inline_text",
    rawTextInline: "Long enough text to split.",
  };

  function makeRepo(status: string) {
    const calls: string[] = [];
    const repo: ChunkerRepoLike = {
      getIngestionSettings: async () => {
        calls.push("getIngestionSettings");
        return {
          status,
          operation: "create",
          taskType: "memory",
          dreaming: "dynamic",
        };
      },
      loadIngestionChunks: async () => [],
      getAppendContext: async () => ({
        contentHash: null,
        contentLength: null,
        tail: null,
      }),
      getContributions: async () => [],
      completeDuplicate: async () => "completed",
      hasEarlierInFlight: async () => false,
      loadReusableChunks: async () => null,
      upgradeIngestion: async () => {},
      revertUpgrade: async () => {},
      markStatusChunking: async () => {
        calls.push("markStatusChunking");
      },
      markCompletedEmpty: async () => {
        calls.push("markCompletedEmpty");
      },
      buildRecords: (_scope, chunks) => {
        calls.push("buildRecords");
        return chunks.map((c, i) => ({
          id: `chunk-${i}`,
          orgId: "o1",
          workspaceId: "ws1",
          sourceId: "src1",
          ingestionId: "ing1",
          rawText: c.text,
          chunkIndex: i,
          chunkStartOffset: 0,
          chunkEndOffset: c.text.length,
          offsetsApproximate: false,
          headingPath: null,
        }));
      },
      persistIndexedChunks: async () => {
        calls.push("persistIndexedChunks");
        return true;
      },
      markFailed: async () => {
        calls.push("markFailed");
      },
      markDreamingScheduleFailed: async () => {
        calls.push("markDreamingScheduleFailed");
      },
    };
    return { repo, calls };
  }

  const makeInputDeps = (repo: ChunkerRepoLike, calls: string[]) => ({
    repo,
    getObjectAsString: async () => {
      calls.push("getObjectAsString");
      return " ";
    },
    split: async (text: string) => {
      calls.push("split");
      return [{ text }];
    },
    embedBatch: async (texts: string[]) => {
      calls.push("embedBatch");
      return texts.map(() => [0.1]);
    },
    schedule: async () => {
      calls.push("schedule");
      return { delayMs: 180_000, scheduled: true };
    },
    queue: new FakeConsolidationQueue(),
    scheduleConfig: schedule,
    defer: async (): Promise<never> => {
      throw new Error("should not defer");
    },
  });

  test.each([
    [
      "missing storage key",
      { ...baseJob, sourceType: "text_file" },
      "storage key",
    ],
    [
      "missing inline text",
      { ...baseJob, rawTextInline: undefined },
      "raw text",
    ],
    [
      "no pre-chunked rows",
      { ...baseJob, preChunked: true },
      "existing chunks",
    ],
  ] as const)("fails %s only after the final attempt", async (_name, data, message) => {
    const { repo, calls } = makeRepo("queued");
    const deps = makeInputDeps(repo, calls);
    const job = { id: "c-job", data, attemptsMade: 0, opts: { attempts: 2 } };

    await expect(handleChunkingJob(job, deps)).rejects.toThrow(message);
    expect(calls).not.toContain("markFailed");

    await expect(
      handleChunkingJob({ ...job, attemptsMade: 1 }, deps),
    ).rejects.toThrow(message);
    expect(calls.filter((call) => call === "markFailed")).toHaveLength(1);
    for (const call of [
      "getObjectAsString",
      "split",
      "embedBatch",
      "persistIndexedChunks",
      "markCompletedEmpty",
      "schedule",
    ]) {
      expect(calls).not.toContain(call);
    }
  });

  test.each([
    ["inline whitespace", { ...baseJob, rawTextInline: " " }],
    ["inline empty string", { ...baseJob, rawTextInline: "" }],
    ["file", { ...baseJob, sourceType: "text_file", storageKey: "empty.txt" }],
  ] as const)("still completes a genuinely empty %s document", async (_name, data) => {
    const { repo, calls } = makeRepo("queued");

    await handleChunkingJob(
      { id: "c-job", data, attemptsMade: 0, opts: { attempts: 1 } },
      makeInputDeps(repo, calls),
    );

    expect(calls).toContain("markCompletedEmpty");
    expect(calls).not.toContain("markFailed");
    expect(calls).not.toContain("embedBatch");
  });

  test("skips chunking and embedding on retry when ingestion is already completed", async () => {
    const { repo, calls } = makeRepo("completed");
    let scheduled = 0;

    await handleChunkingJob(
      { id: "c-job", data: baseJob, attemptsMade: 1, opts: { attempts: 3 } },
      {
        repo,
        getObjectAsString: async () => "",
        split: async () => {
          throw new Error("should not split");
        },
        embedBatch: async () => {
          throw new Error("should not embed");
        },
        schedule: async () => {
          scheduled++;
          return { delayMs: 180_000, scheduled: true };
        },
        queue: new FakeConsolidationQueue(),
        scheduleConfig: schedule,
        defer: async (): Promise<never> => {
          throw new Error("should not defer");
        },
      },
    );

    expect(scheduled).toBe(1);
    expect(calls).toEqual(["getIngestionSettings"]);
  });

  test("stops quietly when the ingestion is deleted before or during the job", async () => {
    for (const lookups of [0, 1]) {
      const { repo, calls } = makeRepo("queued");
      const settings = repo.getIngestionSettings;
      let seen = 0;
      repo.getIngestionSettings = async (id) =>
        seen++ < lookups ? settings(id) : null;
      repo.persistIndexedChunks = async () => {
        throw new Error("violates foreign key constraint");
      };
      await handleChunkingJob(
        { id: "job1", data: baseJob, attemptsMade: 0, opts: { attempts: 1 } },
        {
          ...makeInputDeps(repo, calls),
          schedule: async () => {
            throw new Error("should not schedule");
          },
        },
      );
      expect(calls).not.toContain("markFailed");
      expect(calls.includes("buildRecords")).toBe(lookups === 1);
    }
  });

  test("marks dreamingScheduleFailed instead of markFailed when scheduling fails after indexing", async () => {
    const { repo, calls } = makeRepo("queued");

    await expect(
      handleChunkingJob(
        { id: "c-job", data: baseJob, attemptsMade: 2, opts: { attempts: 3 } },
        {
          repo,
          getObjectAsString: async () => "",
          split: async (text) => [{ text }],
          embedBatch: async (texts) => texts.map(() => [0.1]),
          schedule: async () => {
            throw new Error("redis down");
          },
          queue: new FakeConsolidationQueue(),
          scheduleConfig: schedule,
          defer: async (): Promise<never> => {
            throw new Error("should not defer");
          },
        },
      ),
    ).rejects.toThrow("redis down");

    expect(calls).toContain("persistIndexedChunks");
    expect(calls).toContain("markDreamingScheduleFailed");
    expect(calls).not.toContain("markFailed");
  });
});
