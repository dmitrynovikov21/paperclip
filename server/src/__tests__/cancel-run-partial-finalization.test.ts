import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issues,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const mockTelemetryClient = vi.hoisted(() => ({ track: vi.fn() }));
vi.mock("../telemetry.ts", () => ({ getTelemetryClient: () => mockTelemetryClient }));

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_input?: unknown) => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Cancel partial finalization test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

import { heartbeatService } from "../services/heartbeat.ts";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;

// Parks the next adapter execution until the test releases it, so the test can
// observe the promoted run while it is live.
function holdNextAdapterRun() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<void>((resolve) => {
    mockAdapterExecute.mockImplementationOnce(async () => {
      resolve();
      await released;
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Held adapter run released.",
        provider: "test",
        model: "test-model",
      };
    });
  });
  return { started, release };
}

async function within<T>(promise: Promise<T>, label: string, timeoutMs = 5_000) {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
    }),
  ]);
}

// A database fault the way a failed write looks to cancelRunInternal: a
// trigger raises on exactly one row, after the run row itself became terminal.
async function injectFault(db: Db, input: { name: string; table: string; event: "INSERT" | "UPDATE"; when: string }) {
  const fn = `hela21417_fault_${input.name}`;
  await db.execute(sql.raw(
    `create function ${fn}() returns trigger language plpgsql as $$ begin raise exception 'injected ${input.name} failure (HELA-21417)'; end $$`,
  ));
  await db.execute(sql.raw(
    `create trigger ${fn} before ${input.event} on ${input.table} for each row when (${input.when}) execute function ${fn}()`,
  ));
  return async () => {
    await db.execute(sql.raw(`drop trigger if exists ${fn} on ${input.table}`));
    await db.execute(sql.raw(`drop function if exists ${fn}()`));
  };
}

// Drizzle wraps the database error; the injected message sits in the cause chain.
async function expectInjectedFailure(promise: Promise<unknown>, name: string) {
  const error = await promise.then(() => null, (err: unknown) => err);
  const messages: string[] = [];
  for (let current: unknown = error; current instanceof Error; current = (current as Error & { cause?: unknown }).cause) {
    messages.push(current.message);
  }
  expect(messages.join(" | ")).toMatch(new RegExp(`injected ${name} failure`));
}

// A live holder run: its wake is claimed, the issue locks point at it, and an
// executor wake that arrived meanwhile is parked behind it.
async function seedLiveHolder(db: Db, input: { processPid?: number } = {}) {
  const companyId = randomUUID();
  const agentId = randomUUID();
  await db.insert(companies).values({
    id: companyId,
    name: `Cancel Partial ${companyId.slice(0, 8)}`,
    issuePrefix: `CPF${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
    defaultResponsibleUserId: "board-user",
    requireBoardApprovalForNewAgents: false,
  });
  await db.insert(agents).values({
    id: agentId,
    companyId,
    name: "Long Runner",
    role: "engineer",
    status: "running",
    adapterType: "codex_local",
    adapterConfig: {},
    runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
    permissions: {},
  });
  const issueId = randomUUID();
  const holderWakeId = randomUUID();
  const holderRunId = randomUUID();
  const startedAt = new Date(Date.now() - 2 * 60 * 60_000);
  await db.insert(agentWakeupRequests).values({
    id: holderWakeId,
    companyId,
    agentId,
    source: "assignment",
    triggerDetail: "system",
    reason: "issue_assigned",
    payload: { issueId },
    status: "claimed",
    claimedAt: startedAt,
  });
  await db.insert(heartbeatRuns).values({
    id: holderRunId,
    companyId,
    agentId,
    invocationSource: "assignment",
    status: "running",
    wakeupRequestId: holderWakeId,
    contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
    createdAt: startedAt,
    startedAt,
    ...(input.processPid ? { processPid: input.processPid, processGroupId: input.processPid } : {}),
  });
  await db.update(agentWakeupRequests).set({ runId: holderRunId }).where(eq(agentWakeupRequests.id, holderWakeId));
  await db.insert(issues).values({
    id: issueId,
    companyId,
    title: "Executor wake parked behind a run the watchdog cancels",
    status: "in_progress",
    priority: "high",
    assigneeAgentId: agentId,
    executionRunId: holderRunId,
    executionLockedAt: startedAt,
    checkoutRunId: holderRunId,
  });
  const wakeId = randomUUID();
  await db.insert(agentWakeupRequests).values({
    id: wakeId,
    companyId,
    agentId,
    source: "automation",
    triggerDetail: "system",
    reason: "issue_execution_deferred",
    payload: {
      issueId,
      _paperclipWakeContext: { issueId, taskId: issueId, wakeReason: "issue_commented" },
    },
    status: "deferred_issue_execution",
    requestedAt: new Date(Date.now() - 60_000),
  });
  return { companyId, agentId, issueId, holderWakeId, holderRunId, wakeId };
}

async function readState(db: Db, input: { companyId: string; agentId: string; issueId: string; wakeId: string; holderWakeId: string }) {
  const [wake, holderWake, issue, agent, runs] = await Promise.all([
    db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, input.wakeId)).then((rows) => rows[0]),
    db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, input.holderWakeId)).then((rows) => rows[0]),
    db.select().from(issues).where(eq(issues.id, input.issueId)).then((rows) => rows[0]),
    db.select().from(agents).where(eq(agents.id, input.agentId)).then((rows) => rows[0]),
    db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, input.companyId)),
  ]);
  return { wake, holderWake, issue, agent, runs };
}

function expectPromotedSameWake(state: Awaited<ReturnType<typeof readState>>, wakeId: string) {
  expect(state.wake?.reason).toBe("issue_execution_promoted");
  expect(state.wake?.runId).toBeTruthy();
  const promotedRun = state.runs.find((run) => run.id === state.wake?.runId);
  expect(promotedRun?.wakeupRequestId).toBe(wakeId);
  expect(state.issue?.executionRunId).toBe(promotedRun?.id);
  return promotedRun!;
}

describePostgres("cancel keeps finalizing after a failed step (HELA-21417)", () => {
  let db!: Db;
  let testDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    testDb = await startEmbeddedPostgresTestDatabase("paperclip-cancel-partial-");
    db = createDb(testDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await testDb?.cleanup();
  });

  afterEach(async () => {
    const heartbeat = heartbeatService(db);
    let idlePolls = 0;
    for (let attempt = 0; attempt < 100 && idlePolls < 3; attempt += 1) {
      const active = await db
        .select({ id: heartbeatRuns.id })
        .from(heartbeatRuns)
        .where(inArray(heartbeatRuns.status, ["queued", "running"]));
      idlePolls = active.length === 0 ? idlePolls + 1 : 0;
      await Promise.all(active.map((run) => heartbeat.waitForRunExecutionDrain(run.id)));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });

  it("a failed wake status write still releases the issue and promotes the deferred wake", async () => {
    const heartbeat = heartbeatService(db);
    const fixture = await seedLiveHolder(db);
    const clearFault = await injectFault(db, {
      name: "wake_status",
      table: "agent_wakeup_requests",
      event: "UPDATE",
      when: `NEW.id = '${fixture.holderWakeId}' and NEW.status = 'cancelled'`,
    });
    const promotedAdapter = holdNextAdapterRun();
    try {
      await expectInjectedFailure(heartbeat.cancelRun(fixture.holderRunId, "reaped by watchdog"), "wake_status");
      await within(promotedAdapter.started, "promoted adapter start");

      const state = await readState(db, fixture);
      expect(state.runs.find((run) => run.id === fixture.holderRunId)?.status).toBe("cancelled");
      // Only the holder wake's own write failed; it is the one row left behind.
      expect(state.holderWake?.status).toBe("claimed");
      const promotedRun = expectPromotedSameWake(state, fixture.wakeId);
      expect(promotedRun.agentId).toBe(fixture.agentId);
      expect(state.issue?.checkoutRunId).not.toBe(fixture.holderRunId);
      expect(state.runs).toHaveLength(2);
    } finally {
      await clearFault();
      promotedAdapter.release();
    }
  }, 30_000);

  it("a failed run event write still releases the issue and promotes the deferred wake", async () => {
    const heartbeat = heartbeatService(db);
    const fixture = await seedLiveHolder(db);
    const clearFault = await injectFault(db, {
      name: "run_event",
      table: "heartbeat_run_events",
      event: "INSERT",
      when: `NEW.run_id = '${fixture.holderRunId}'`,
    });
    const promotedAdapter = holdNextAdapterRun();
    try {
      await expectInjectedFailure(heartbeat.cancelRun(fixture.holderRunId, "reaped by watchdog"), "run_event");
      await within(promotedAdapter.started, "promoted adapter start");

      const state = await readState(db, fixture);
      expect(state.runs.find((run) => run.id === fixture.holderRunId)?.status).toBe("cancelled");
      expect(state.holderWake).toMatchObject({ status: "cancelled", runId: fixture.holderRunId });
      expectPromotedSameWake(state, fixture.wakeId);
      expect(state.runs).toHaveLength(2);
    } finally {
      await clearFault();
      promotedAdapter.release();
    }
  }, 30_000);

  it("a failed release keeps the lock on the cancelled holder, still finalizes the agent, and the stale-lock sweep promotes the same wake", async () => {
    const heartbeat = heartbeatService(db);
    const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
    const childExited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    const fixture = await seedLiveHolder(db, { processPid: child.pid! });
    const clearFault = await injectFault(db, {
      name: "issue_release",
      table: "issues",
      event: "UPDATE",
      when: `OLD.execution_run_id = '${fixture.holderRunId}' and NEW.execution_run_id is distinct from OLD.execution_run_id`,
    });
    let promotedAdapter: ReturnType<typeof holdNextAdapterRun> | null = null;
    try {
      await expectInjectedFailure(heartbeat.cancelRun(fixture.holderRunId, "reaped by watchdog"), "issue_release");
      // The run's processes are gone even though the request failed.
      await within(childExited, "holder process exit");

      const failed = await readState(db, fixture);
      expect(failed.runs.find((run) => run.id === fixture.holderRunId)?.status).toBe("cancelled");
      expect(failed.holderWake).toMatchObject({ status: "cancelled", runId: fixture.holderRunId });
      expect(failed.issue?.executionRunId).toBe(fixture.holderRunId);
      expect(failed.wake).toMatchObject({ status: "deferred_issue_execution", runId: null });
      // The agent slot is released even though the issue release failed.
      expect(failed.agent?.status).toBe("idle");
      expect(failed.runs).toHaveLength(1);

      await clearFault();
      promotedAdapter = holdNextAdapterRun();
      await heartbeat.sweepStaleIssueLocks();
      await within(promotedAdapter.started, "promoted adapter start");

      const state = await readState(db, fixture);
      const promotedRun = expectPromotedSameWake(state, fixture.wakeId);
      expect(promotedRun.agentId).toBe(fixture.agentId);
      expect(state.runs).toHaveLength(2);
    } finally {
      await clearFault();
      promotedAdapter?.release();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, 30_000);
});
