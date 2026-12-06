// Resumed / job-turn identity tests (F5, 2026-12-06 audit follow-ups).
//
// Run: npx tsx server/agent/__tests__/test-resume-job-identity.ts
// Exit 0 on pass, non-zero on failure.
//
// No live Firebase needed: the identity store is a fake Firestore
// (setCloudHandleForTests); jobs + turn checkpoints land in a tmp cwd.
//
// Pins:
//   - A resumed turn carries the CHECKPOINTED VERIFIED uid (F5a): the
//     turn start stamps the uid it resolved onto the checkpoint record
//     (activeTurn.record.googleSub), and the resume passes that stamped
//     uid back via checkpointedGoogleSub — preferred over the pairing
//     slot — so a re-sign-in that minted a NEW pairing cannot strand
//     the resume under the old slot. The stamped uid is the turn-start
//     verified uid (server-side, never client input), not a frozen
//     ownerKey. When no uid was checkpointed, the slot is re-read fresh
//     at turn start, and resolveTurnGoogleSub re-reads the pairing slot
//     on every call (fresh store read, never cached).
//   - A job turn uses the queue-time verified googleSub over the frozen
//     pairingId: runJobTurn passes job.googleSub into the turn, and
//     resolveTurnGoogleSub prefers it over the pairing slot — even when
//     the slot has since changed hands (re-sign-in under a new pairing).
//   - An agent-queued createJob carries the turn's googleSub: the
//     createJob seam persists the 4th argument, and the turn's uid is
//     present in execCtx at the tool-call site (buildExecCtx sets
//     googleSub: turnGoogleSub). FIXED 2026-12-06 (F5c): the queue_job
//     tool handler (geminiService.ts:8134) now passes
//     execCtx?.googleSub ?? null to createJob, so an agent-queued job
//     lands with the turn's verified uid (check C3 asserts UID_A).
//   - A resume whose slot identity cannot be read surfaces an HONEST
//     identity error (GOOGLE_IDENTITY_READ_FAILED, "Could not read your
//     Google sign-in — please try again.") from resolveTurnGoogleSub
//     and out of a resume-shaped handleOrchestratedChat call, before
//     any turn work — never NO_PROVIDER_KEYS. A missing identity doc
//     (signed out) is different: it resolves to null, not an error.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';

// Fake Firebase uids (test fixtures only — not real account ids).
const UID_A = 'firebase-uid-aaa-00000000000000000001';
const UID_B = 'firebase-uid-bbb-00000000000000000002';
const UID_C = 'firebase-uid-ccc-00000000000000000003';
const PAIRING_A = 'c'.repeat(32);
const PAIRING_B = 'd'.repeat(32);

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-resume-identity';

// Isolated cwd: jobs.json + turn checkpoints land in a tmp dir, never
// in the repo's data/ dir.
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-resume-identity-'));
process.chdir(TMP_DIR);

const {
  setCloudHandleForTests,
  GOOGLE_IDENTITY_READ_FAILED,
} = await import('../googleSignIn.ts');

const { createJob, getJob } = await import('../jobs.ts');
const {
  resolveTurnGoogleSub,
  handleOrchestratedChat,
} = await import('../apiOrchestrator.ts');
type OrchestratedChatResponse = Parameters<typeof handleOrchestratedChat>[1];
type PersistedTurnRecord = NonNullable<
  Parameters<typeof handleOrchestratedChat>[0]['resumeCheckpoint']
>;
const {
  saveTurnCheckpoint,
  listInterruptedTurnCheckpoints,
} = await import('../turnState.ts');
const { executeServerTool } = await import('../geminiService.ts');
const { NO_PROVIDER_KEYS_CODE, NO_PROVIDER_KEYS_MESSAGE } = await import('../../router/keys.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- In-memory fake Firestore (only the chain googleSignIn uses) --------
// .get() fails `failGetTimes` times (transient) before answering, so the
// retry behaviour is observable via getCalls.
class FakeRef {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly path: string,
    private readonly state: { failGetTimes: number; getCalls: number; setCalls: number },
  ) {}

  collection(name: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${name}`, this.state);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${id}`, this.state);
  }

  get(): Promise<{ exists: boolean; data: () => unknown }> {
    this.state.getCalls += 1;
    if (this.state.failGetTimes > 0) {
      this.state.failGetTimes -= 1;
      return Promise.reject(new Error('fake Firestore unavailable'));
    }
    const data = this.store.get(this.path);
    return Promise.resolve({ exists: data !== undefined, data: () => data });
  }

  set(data: Record<string, unknown>): Promise<void> {
    this.state.setCalls += 1;
    this.store.set(this.path, { ...data });
    return Promise.resolve();
  }

  delete(): Promise<void> {
    this.store.delete(this.path);
    return Promise.resolve();
  }
}

class FakeFirestore {
  readonly store = new Map<string, unknown>();
  readonly state = { failGetTimes: 0, getCalls: 0, setCalls: 0 };

  collection(name: string): FakeRef {
    return new FakeRef(this.store, name, this.state);
  }
}

function identityDocPath(pairingId: string): string {
  return `nexus_users/test-uid/googleIdentities/${pairingId}`;
}

function identityDoc(uid: string, email: string) {
  return { uid, email, role: 'admin' as const, verifiedAtMs: Date.now() };
}

function makeCheckpoint(sessionId: string, ownerKey: string): PersistedTurnRecord {
  return {
    turnId: `turn_${sessionId}`,
    sessionId,
    ownerKey,
    mode: 'coding',
    prompt: 'build a shop',
    status: 'running',
    startedAt: 1700000000000,
    updatedAt: 1700000000000,
    actionSteps: [],
    activityLogs: [],
    actionLog: null,
    modifiedFiles: [],
    committedText: '',
    teamStatuses: [],
    pendingQuestion: null,
    failedApis: [],
    doneFiles: [],
    pendingFiles: [],
    failedFiles: [],
  };
}

function headlessRes(): OrchestratedChatResponse {
  return {
    setHeader() {},
    on() { return this; },
    once() { return this; },
    write() { return true; },
    end() {},
  };
}

async function main(): Promise<void> {
  const testDir = path.dirname(new URL(import.meta.url).pathname);
  try {
    // --- A: a resumed turn re-resolves identity fresh ---------------------
    await check('resume: the same pairing slot is re-read fresh on every call (no frozen uid)', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), identityDoc(UID_A, 'a@example.com'));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      // The original turn ran as UID_A under PAIRING_A.
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A }), UID_A);
      // The identity stored under that SAME pairing changed after the
      // turn checkpointed (re-sign-in re-stored the slot). A resume
      // must see the new uid, not the checkpoint-era one.
      fake.store.set(identityDocPath(PAIRING_A), identityDoc(UID_B, 'b@example.com'));
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A }), UID_B);
      assert.equal(fake.state.getCalls, 2, 'each resolve is a fresh store read, not a cached/frozen value');
    });

    await check('resume: a checkpoint built without a stamped uid round-trips with none (the stamp is added only by the turn start)', async () => {
      await saveTurnCheckpoint(makeCheckpoint('session_resume_a', PAIRING_A));
      const listed = await listInterruptedTurnCheckpoints();
      const found = listed.find((r) => r.sessionId === 'session_resume_a');
      assert.ok(found, 'the saved checkpoint must be listed as interrupted');
      assert.equal(found.ownerKey, PAIRING_A);
      assert.equal('googleSub' in (found as unknown as Record<string, unknown>), false);
      assert.equal(JSON.stringify(found).includes('googleSub'), false, 'no uid is invented by the checkpoint writer — only the turn start stamps one');
    });

    await check('source: resume passes the checkpointed verified uid (googleSub) and identity resolves before any turn work', async () => {
      const turnStateText = await fs.readFile(path.join(testDir, '..', 'turnState.ts'), 'utf-8');
      const recordAt = turnStateText.indexOf('export interface PersistedTurnRecord {');
      assert.ok(recordAt !== -1, 'PersistedTurnRecord must exist');
      const recordText = turnStateText.slice(recordAt, turnStateText.indexOf('export interface SseResponseLike {', recordAt));
      assert.equal(recordText.includes('googleSub'), false, 'the checkpoint record type declares no googleSub field — the uid rides as a stamped extra property, not a frozen slot');

      const orchText = await fs.readFile(path.join(testDir, '..', 'apiOrchestrator.ts'), 'utf-8');
      // F5a: the turn start stamps the verified uid it resolved onto the
      // checkpoint record, and the resume passes that stamped uid back.
      assert.ok(orchText.includes('(activeTurn.record as TurnRecordWithGoogleSub).googleSub = turnGoogleSub'), 'the turn start stamps its resolved verified uid onto the checkpoint');
      assert.ok(orchText.includes('function checkpointedGoogleSub('), 'checkpointedGoogleSub must exist to read the stamped uid back');
      const resumeAt = orchText.indexOf('export async function resumeInterruptedChatTurns()');
      assert.ok(resumeAt !== -1, 'resumeInterruptedChatTurns must exist');
      const callAt = orchText.indexOf('void handleOrchestratedChat(', resumeAt);
      assert.ok(callAt !== -1, 'resume must drive handleOrchestratedChat');
      const callText = orchText.slice(callAt, orchText.indexOf('headlessRes,', callAt));
      assert.ok(callText.includes('pairingId: cp.ownerKey'), 'resume hands the checkpoint pairingId to the turn');
      assert.ok(callText.includes("cp.ownerKey !== 'legacy'"), 'resume never passes the legacy ownerKey as a pairingId');
      assert.ok(callText.includes('googleSub: checkpointedGoogleSub(cp)'), 'resume passes the checkpointed VERIFIED uid — not a frozen ownerKey-derived uid — so a re-sign-in that minted a new pairing cannot strand the resume under the old slot');
      assert.equal(callText.includes('googleSub: cp.ownerKey'), false, 'resume never derives the uid from the frozen ownerKey');
      // Identity resolution happens at the top of handleOrchestratedChat,
      // before the turn record is created and before the gate can emit
      // NO_PROVIDER_KEYS.
      const resolveAt = orchText.indexOf('const turnGoogleSub = await resolveTurnGoogleSub(req);');
      const createAt = orchText.indexOf('createActiveTurn({', resolveAt);
      const noKeysAt = orchText.indexOf("sendEvent({ type: 'text', text: NO_PROVIDER_KEYS_MESSAGE });", resolveAt);
      assert.ok(resolveAt !== -1 && createAt !== -1 && noKeysAt !== -1, 'resolver call, turn creation and NO_PROVIDER_KEYS emission must all exist');
      assert.ok(resolveAt < createAt, 'identity resolves before the turn record is created');
      assert.ok(resolveAt < noKeysAt, 'identity resolves before any NO_PROVIDER_KEYS can be emitted');
    });

    // --- B: a job turn uses the queue-time verified googleSub -------------
    await check('job: the stored queue-time googleSub beats the (changed) pairing slot at run time', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), identityDoc(UID_A, 'a@example.com'));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      // Queued while signed in as UID_A under PAIRING_A.
      const job = await createJob('build a shop', 'session_job_a', PAIRING_A, UID_A);
      assert.equal(job.googleSub, UID_A);
      // The user then re-signed in; the identity under PAIRING_A is now UID_B.
      fake.store.set(identityDocPath(PAIRING_A), identityDoc(UID_B, 'b@example.com'));
      const stored = await getJob(job.id);
      assert.equal(stored?.googleSub, UID_A, 'the queue-time uid survives on the stored job record');
      // The headless job turn resolves from the stored record, not the slot.
      assert.equal(
        await resolveTurnGoogleSub({ pairingId: stored?.pairingId ?? null, googleSub: stored?.googleSub ?? null }),
        UID_A,
      );
      assert.equal(
        await resolveTurnGoogleSub({ pairingId: PAIRING_A, googleSub: null }),
        UID_B,
        'control: without the queue-time uid the same slot now resolves to UID_B',
      );
    });

    await check('job: the queue-time googleSub wins even when the slot now belongs to a different account', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_B), identityDoc(UID_C, 'c@example.com'));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      // Job queued as UID_A; the user has since signed in minting a NEW
      // pairing (PAIRING_B, UID_C). The job turn must still act as UID_A.
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_B, googleSub: UID_A }), UID_A);
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_B, googleSub: null }), UID_C);
    });

    await check('job: a job queued without a verified token (googleSub null) falls back to the pairing slot', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), identityDoc(UID_B, 'b@example.com'));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      const job = await createJob('build a blog', 'session_job_b', PAIRING_A);
      assert.equal(job.googleSub, null);
      assert.equal((await getJob(job.id))?.googleSub, null);
      assert.equal(await resolveTurnGoogleSub({ pairingId: job.pairingId ?? null, googleSub: job.googleSub ?? null }), UID_B);
    });

    await check('source: runJobTurn passes job.googleSub into the turn; POST /api/jobs stamps the verified Bearer uid', async () => {
      const serverText = await fs.readFile(path.join(testDir, '..', '..', '..', 'server.ts'), 'utf-8');
      const workerAt = serverText.indexOf('async function runJobTurn');
      assert.ok(workerAt !== -1, 'runJobTurn must exist');
      const workerText = serverText.slice(workerAt, workerAt + 8000);
      assert.ok(workerText.includes('googleSub: job.googleSub ?? null'), 'the job worker passes the queue-time uid into handleOrchestratedChat');
      assert.ok(workerText.includes('pairingId: job.pairingId ?? null'), 'the job worker still passes the frozen pairingId alongside it');
      assert.ok(serverText.includes('createJob(prompt, sessionId, resolvePairingId(req), jobGoogleSub)'), 'POST /api/jobs stamps the queue-time uid into createJob');
      assert.ok(serverText.includes('jobProfile = await verifyFirebaseIdToken(jobToken)'), 'the stamped uid comes from a verified Bearer token, never the body');
      assert.ok(serverText.includes('jobGoogleSub = jobProfile.uid'), 'the stamped uid is the verified profile uid');
    });

    // --- C: an agent-queued createJob carries the turn's googleSub --------
    await check('agent-job: createJob with the turn googleSub carries it (persisted + re-read)', async () => {
      // The turn's resolved uid, as the orchestrator threads it into
      // execCtx (buildExecCtx: googleSub: turnGoogleSub).
      const turnGoogleSub = UID_A;
      const job = await createJob('build a shop by morning', 'session_agent_job_a', PAIRING_A, turnGoogleSub);
      assert.equal(job.googleSub, turnGoogleSub);
      assert.equal((await getJob(job.id))?.googleSub, turnGoogleSub);
    });

    await check('agent-job: queue_job stamps the calling pairing, and the turn uid is present in execCtx at the call site', async () => {
      const result = (await executeServerTool('queue_job', { Prompt: 'build a probe shop' }, undefined, {
        sessionId: 'session_agent_job_b',
        pairingId: PAIRING_A,
        googleSub: UID_A,
      })) as { success?: unknown; jobId?: unknown };
      assert.equal(result.success, true);
      assert.equal(typeof result.jobId, 'string');
      const job = await getJob(result.jobId as string);
      assert.ok(job, 'the agent-queued job must be retrievable');
      assert.equal(job?.pairingId, PAIRING_A, 'S18-H9: the job is stamped with the calling pairing');

      const orchText = await fs.readFile(path.join(testDir, '..', 'apiOrchestrator.ts'), 'utf-8');
      const ctxAt = orchText.indexOf('const buildExecCtx');
      assert.ok(ctxAt !== -1, 'buildExecCtx must exist');
      const ctxText = orchText.slice(ctxAt, ctxAt + 6000);
      assert.ok(ctxText.includes('googleSub: turnGoogleSub'), 'the turn uid is threaded into the tool-call execCtx — it is available at the queue_job call site');
    });

    await check('agent-job: queue_job passes the turn googleSub (job.googleSub is UID_A)', async () => {
      const result = (await executeServerTool('queue_job', { Prompt: 'build a gap-probe shop' }, undefined, {
        sessionId: 'session_agent_job_c',
        pairingId: PAIRING_A,
        googleSub: UID_A,
      })) as { success?: unknown; jobId?: unknown };
      assert.equal(result.success, true);
      assert.equal(typeof result.jobId, 'string');
      const job = await getJob(result.jobId as string);
      assert.ok(job, 'the agent-queued job must be retrievable');
      // FLIPPED 2026-12-06 (F5c): the handler now passes
      // execCtx?.googleSub ?? null as createJob's 4th argument, so the
      // agent-queued job persists the turn's verified uid and the job
      // turn runs from that uid, not the pairing slot.
      assert.equal(job?.googleSub, UID_A);
    });

    // --- D: a resume with unresolvable identity fails honestly ------------
    await check('resume: a persistent slot-read failure throws the honest coded error, never NO_PROVIDER_KEYS', async () => {
      const fake = new FakeFirestore();
      fake.state.failGetTimes = 10;
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      let thrown: unknown;
      try {
        await resolveTurnGoogleSub({ pairingId: PAIRING_A });
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown instanceof Error, 'must throw after retries, not resolve to null');
      assert.equal((thrown as { code?: unknown }).code, GOOGLE_IDENTITY_READ_FAILED);
      assert.equal((thrown as Error).message, 'Could not read your Google sign-in — please try again.');
      assert.notEqual((thrown as { code?: unknown }).code, NO_PROVIDER_KEYS_CODE);
      assert.notEqual((thrown as Error).message, NO_PROVIDER_KEYS_MESSAGE);
      assert.equal(/API key/i.test((thrown as Error).message), false, 'the honest error must not mention API keys');
      assert.equal(fake.state.getCalls, 3, 'exactly 3 read attempts, then the honest throw');
    });

    await check('resume: the same failure thrown out of a resume-shaped handleOrchestratedChat call, before any turn work', async () => {
      const fake = new FakeFirestore();
      fake.state.failGetTimes = 10;
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      let thrown: unknown;
      try {
        await handleOrchestratedChat(
          {
            messages: [{ role: 'user', parts: [{ text: 'Continue from saved checkpoint.' }] }],
            sessionId: 'session_resume_b',
            pairingId: PAIRING_A,
            mode: 'coding',
            resumeCheckpoint: makeCheckpoint('session_resume_b', PAIRING_A),
            resumeFromRestart: true,
          },
          headlessRes(),
        );
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown instanceof Error, 'the resumed turn must reject, not run on a null identity');
      assert.equal((thrown as { code?: unknown }).code, GOOGLE_IDENTITY_READ_FAILED);
      assert.equal((thrown as Error).message, 'Could not read your Google sign-in — please try again.');
      assert.notEqual((thrown as { code?: unknown }).code, NO_PROVIDER_KEYS_CODE);
      assert.notEqual((thrown as Error).message, NO_PROVIDER_KEYS_MESSAGE);
    });

    await check('resume: a missing identity doc resolves to null (signed out), not an error', async () => {
      const fake = new FakeFirestore();
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A }), null);
      assert.equal(fake.state.getCalls, 1, 'a missing doc is one read, no retry, no throw');
    });
  } finally {
    setCloudHandleForTests(null);
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\ntest-resume-job-identity: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-resume-job-identity: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
