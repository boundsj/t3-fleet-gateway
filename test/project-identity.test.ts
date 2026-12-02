import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { projectGrant, setProjectAccess } from '../src/oauth/projectAccess.ts';
import { changeThreadScopes } from '../src/oauth/threadScopes.ts';
import { MINUTE } from '../src/time.ts';
import { startJob, startJobHarness } from './helpers/jobs.ts';
import { tempDir } from './helpers/tmp.ts';

const actions = [
  ['work_status', {}], ['work_messages', {}], ['work_continue', { requestId: 'resume', message: 'Synthetic follow-up' }],
  ['work_respond', { requestId: 'synthetic-question', answers: {} }], ['work_cancel', {}], ['work_settle', { requestId: 'settle' }],
] as const;
for (const origin of ['gateway', 'standing', 'adopted'] as const) for (const [action, args] of actions) {
  test(`a changed project bounds ${action} for ${origin} jobs`, async (t) => {
    const h = await startJobHarness(t, { host: { discovery: { enabled: true } } });
    const { jobs, db, config } = h.gw.services;
    changeThreadScopes(db, h.gw.clock, h.agent.clientId, 'grant', ['threads:read', 'threads:control']);
    let jobId: string;
    if (origin === 'gateway') {
      jobId = (await startJob(h.agent)).jobId;
      await h.tick();
    } else {
      const thread = h.fake.launchDirect({ projectId: 'project-1', title: 'Synthetic conversation', message: 'Synthetic task' });
      jobId = origin === 'standing'
        ? (await jobs.adopt({ project: 'pilot', threadId: thread.threadId })).job.id
        : (await h.agent.call<{ job: { jobId: string } }>('work_adopt', {
          host: 'main', projectId: 'project-1', threadId: thread.threadId, requestId: 'adopt',
        })).job.jobId;
    }
    const job = jobs.store.require(jobId);
    h.fake.finishTurn(job.threadId!, 'Synthetic original reply');
    await h.tickAfter(MINUTE);
    const thread = h.fake.threads.get(job.threadId!)!;
    thread.projectId = 'project-2';
    h.fake.calls.length = 0;
    // Each action starts with fresh, unflagged synthetic evidence.
    if (action === 'work_status') {
      const status = await h.agent.call<{ state: string; settled: boolean | null; lastError: { code: string } }>(action, { jobId, ...args });
      assert.equal(status.state, 'failed');
      assert.equal(status.settled, null);
      assert.equal(status.lastError.code, 'thread_project_changed');
    } else assert.equal((await h.agent.callError(action, { jobId, ...args })).code, 'job_state_conflict', action);
    for (const name of ['t3_thread_send', 't3_thread_interrupt', 't3_pending_request_respond', 't3_thread_organize']) {
      assert.ok(!h.fake.calls.includes(name), name);
    }
    assert.equal(jobs.store.require(jobId).t3ProjectId, 'project-1', 'never relabel the original grant');
    assert.equal(jobs.store.hasProjectConflict(jobId), true);
    setProjectAccess(db, h.agent.clientId, [projectGrant(config, 'pilot')]);
    assert.deepEqual((await h.agent.call<{ jobs: unknown[] }>('work_list')).jobs, []);
    const feed = await h.agent.call<{ events: unknown[]; attention: unknown[] }>('work_feed', { mine: false });
    assert.deepEqual(feed.events, []);
    assert.deepEqual(feed.attention, []);
    assert.equal((await h.agent.callError('work_status', { jobId })).code, 'insufficient_scope');
  });
}

test('watcher rejects changed-project content before caching messages, questions, activity or notification events', async (t) => {
  const dataDir = tempDir(t);
  writeFileSync(join(dataDir, 'synthetic.key'), 'synthetic-header-value', { mode: 0o600 });
  const h = await startJobHarness(t, { dataDir, webhookSender: { autoStart: false }, webhooks: { subscriptions: [{
    id: 'synthetic', enabled: true, url: 'https://receiver.example.com/events', auth: { header: 'X-Key', secretFile: 'synthetic.key' },
    excerptChars: 500,
  }] } });
  const jobId = (await startJob(h.agent)).jobId;
  await h.tick();
  const { jobs, db, webhooks, config } = h.gw.services;
  h.fake.finishTurn(h.fake.threadForJob(jobId).threadId, 'Synthetic original reply');
  await h.tick();
  const before = jobs.store.require(jobId);
  const archive = db.prepare('SELECT * FROM webhook_archive').all();
  assert.ok(archive.length > 0);
  const thread = h.fake.threadForJob(jobId);
  thread.projectId = 'project-2';
  h.fake.userTurn(thread.threadId, 'Synthetic destination task');
  h.fake.finishTurn(thread.threadId, 'Synthetic destination reply');
  h.fake.askQuestion(thread.threadId, [{ id: 'q', header: 'Synthetic', question: 'Synthetic destination question', options: [] }]);
  h.fake.addActivity(thread.threadId, 'notification');
  await h.tickAfter(MINUTE);
  const after = jobs.store.require(jobId);
  for (const field of ['latestMessageExcerpt', 'readPosition', 'activityPosition', 'pullRequests'] as const) {
    assert.deepEqual(after[field], before[field], field);
  }
  assert.equal(jobs.store.hasProjectConflict(jobId), true);
  assert.equal(after.state, 'failed');
  assert.deepEqual(after.pendingRequestIds, []);
  assert.deepEqual(db.prepare('SELECT * FROM webhook_archive').all(), archive);
  assert.deepEqual(webhooks.claim(10, 30_000), [], 'captured deliveries cannot leave after an identity conflict');
  assert.equal(webhooks.replay('synthetic', { afterCursor: '0' }).queued, 0);
  setProjectAccess(db, h.agent.clientId, [projectGrant(config, 'pilot')]);
  const views = JSON.stringify([await h.agent.call('work_list'), await h.agent.call('work_feed'), await h.agent.call('fleet_status')]);
  assert.ok(!views.includes(jobId));
  assert.ok(!h.gw.logs.join('\n').includes('Synthetic destination'));
  thread.projectId = 'project-1';
  await h.tickAfter(MINUTE);
  assert.equal(jobs.store.hasProjectConflict(jobId), true, 'returning to the original id cannot certify previously cached history');
});

test('every worker-message page and item read confirms the project, including a change between reads', async (t) => {
  const h = await startJobHarness(t);
  const jobId = (await startJob(h.agent)).jobId;
  await h.tick();
  const thread = h.fake.threadForJob(jobId);
  h.fake.finishTurn(thread.threadId, 'Synthetic reply');
  h.fake.holdResponses.add('t3_thread_read');
  const messages = h.agent.callError('work_messages', { jobId });
  await h.fake.whenHeld('t3_thread_read');
  thread.projectId = 'project-2';
  h.fake.holdResponses.delete('t3_thread_read');
  h.fake.releaseHeld();
  assert.equal((await messages).code, 'job_state_conflict');
  assert.equal(h.gw.services.jobs.store.hasProjectConflict(jobId), true);
});

test('unchanged old-host threads remain usable; absent recorded identity refuses control', async (t) => {
  const h = await startJobHarness(t);
  const jobId = (await startJob(h.agent)).jobId;
  await h.tick();
  const thread = h.fake.threadForJob(jobId);
  h.fake.threadDetailOverrides.set(thread.threadId, { settled: undefined, archived: undefined, runtimeMode: undefined });
  await h.agent.call('work_status', { jobId });
  await h.agent.call('work_continue', { jobId, message: 'Synthetic continuation', requestId: 'old-host' });
  assert.equal(h.fake.sends.length, 1);
  h.gw.services.db.prepare('UPDATE jobs SET t3_project_id = NULL WHERE id = ?').run(jobId);
  assert.equal((await h.agent.callError('work_continue', { jobId, message: 'Synthetic blocked continuation', requestId: 'unknown' })).code, 'job_state_conflict');
  assert.equal(h.fake.sends.length, 1);
});

test('settled metadata detects project changes and old summaries cannot postpone identity checks indefinitely', async (t) => {
  const h = await startJobHarness(t);
  const jobId = (await startJob(h.agent)).jobId;
  await h.tick();
  const thread = h.fake.threadForJob(jobId);
  h.fake.finishTurn(thread.threadId, 'Synthetic final reply');
  thread.settled = true;
  await h.tick();
  const { jobs } = h.gw.services;
  const original = jobs.store.require(jobId);
  assert.notEqual(original.monitoringSettledAt, null);
  thread.projectId = 'project-2';
  // An older summary has no project field and reports no other change.
  await h.tickAfter(MINUTE);
  assert.equal(jobs.store.hasProjectConflict(jobId), false);
  await h.tickAfter(15 * MINUTE);
  assert.equal(jobs.store.hasProjectConflict(jobId), true);
});

test('project-aware monitoring wakes a changed identity even if other summary fields stay the same', async (t) => {
  const h = await startJobHarness(t);
  const jobId = (await startJob(h.agent)).jobId;
  await h.tick();
  const thread = h.fake.threadForJob(jobId);
  h.fake.finishTurn(thread.threadId, 'Synthetic final reply');
  thread.settled = true;
  await h.tick();
  thread.projectId = 'project-2';
  h.fake.threadListPages.set(0, { projectId: null, threads: [{
    threadId: thread.threadId, projectId: thread.projectId, status: thread.status, settled: true,
    latestRunId: thread.runs.at(-1)!.runId, updatedAt: thread.updatedAt,
  }], total: 1, nextCursor: null });
  await h.tickAfter(MINUTE);
  assert.equal(h.gw.services.jobs.store.hasProjectConflict(jobId), true);
});


test('attachment follow-ups recheck project identity after upload preparation', async (t) => {
  const h = await startJobHarness(t);
  const jobId = (await startJob(h.agent)).jobId;
  await h.tick();
  const thread = h.fake.threadForJob(jobId);
  h.fake.holdResponses.add('t3_attachment_prepare_upload');
  const followup = h.agent.callError('work_continue', { jobId, requestId: 'with-file', message: 'Synthetic file follow-up',
    attachments: [{ name: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('Synthetic attachment').toString('base64') }],
  });
  await h.fake.whenHeld('t3_attachment_prepare_upload');
  thread.projectId = 'project-2';
  h.fake.holdResponses.delete('t3_attachment_prepare_upload');
  h.fake.releaseHeld();
  assert.equal((await followup).code, 'job_state_conflict');
  assert.equal(h.fake.attachmentSends.length, 0);
  assert.equal(h.gw.services.jobs.store.hasProjectConflict(jobId), true);
});

test('missing upstream project identity cannot authorize new questions, messages or mutations', async (t) => {
  const h = await startJobHarness(t);
  const jobId = (await startJob(h.agent)).jobId;
  await h.tick();
  const thread = h.fake.threadForJob(jobId);
  h.fake.askQuestion(thread.threadId, [{ id: 'q', header: 'Synthetic', question: 'Synthetic question', options: [] }]);
  await h.tick();
  h.fake.threadDetailOverrides.set(thread.threadId, { projectId: undefined });
  h.fake.calls.length = 0;
  const status = await h.agent.call<{ pendingRequests: { questions: unknown }[] }>('work_status', { jobId });
  assert.ok(status.pendingRequests.length > 0);
  assert.ok(status.pendingRequests.every((request) => request.questions === null));
  assert.ok(!h.fake.calls.includes('t3_pending_request_read'));
  assert.equal((await h.agent.callError('work_messages', { jobId })).code, 't3_invalid_response');
  assert.equal((await h.agent.callError('work_continue', { jobId, message: 'Synthetic', requestId: 'missing-metadata' })).code, 't3_invalid_response');
  assert.equal(h.fake.sends.length, 0);
});


for (const state of ['running', 'needs_input', 'cancel_requested'] as const) {
  test(`a project conflict ends ${state} tracking and frees capacity without stopping T3`, async (t) => {
    const h = await startJobHarness(t, { maxConcurrentJobs: 1 });
    const jobId = (await startJob(h.agent, 'Synthetic first task', { requestId: 'first' })).jobId;
    await h.tick();
    const { jobs, db } = h.gw.services;
    jobs.store.transition(jobId, { from: ['running'], to: state });
    db.prepare(`UPDATE jobs SET workspace_kind = 'root', workspace_root_key = 'synthetic-root',
      workspace_root_held_at = ?, workspace_resume_tokens = '["synthetic-resume"]' WHERE id = ?`).run(h.gw.clock(), jobId);
    const nextId = (await startJob(h.agent, 'Synthetic second task', { requestId: 'second' })).jobId;
    h.fake.threadForJob(jobId).projectId = 'project-2';
    await h.tickAfter(MINUTE);
    const failed = jobs.store.require(jobId);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.lastErrorCode, 'thread_project_changed');
    assert.equal(failed.workspaceRootHeldAt, null);
    assert.deepEqual(failed.workspaceResumeTokens, []);
    assert.equal(jobs.store.require(nextId).state, 'running');
    assert.equal(jobs.store.slotHolders('main'), 1, 'only the second job holds a slot');
    assert.ok(!h.fake.calls.includes('t3_thread_interrupt'));
    const events = jobs.store.recentEvents(jobId, 100);
    assert.equal(events.filter((event) => event.type === 'project_identity_changed').length, 1);
    await h.tick();
    assert.equal(jobs.store.require(nextId).state, 'running');
    assert.equal(h.fake.launches.length, 2);
    await h.tickAfter(MINUTE);
    assert.deepEqual(jobs.store.recentEvents(jobId, 100), events, 'terminal tracking produces no repeating watcher errors or events');
    assert.ok(!h.gw.logs.some((line) => line.includes('jobs.watch_failed')));
  });
}

for (const failure of ['event', 'reservation'] as const) {
  test(`conflicting launch persistence rolls back binding, state, history and reservation together on ${failure} failure`, async (t) => {
    const h = await startJobHarness(t, { pilot: { workspaceMode: 'scratch' } });
    h.fake.scratchProjectId = 'project-2';
    const jobId = (await startJob(h.agent)).jobId;
    h.fake.holdResponses.add('t3_thread_launch');
    const tick = h.tick();
    await h.fake.whenHeld('t3_thread_launch');
    const { db, jobs } = h.gw.services;
    db.prepare(`UPDATE jobs SET workspace_root_key = 'synthetic-root', workspace_root_held_at = ?,
      workspace_resume_tokens = '["synthetic-resume"]' WHERE id = ?`).run(h.gw.clock(), jobId);
    const before = jobs.store.require(jobId);
    const events = jobs.store.recentEvents(jobId, 100);
    db.exec(failure === 'event'
      ? `CREATE TRIGGER synthetic_failure BEFORE INSERT ON job_events WHEN NEW.type = 'project_identity_changed'
          BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;`
      : `CREATE TRIGGER synthetic_failure BEFORE UPDATE OF workspace_root_held_at ON jobs WHEN NEW.workspace_root_held_at IS NULL
          BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;`);
    h.fake.holdResponses.delete('t3_thread_launch');
    h.fake.releaseHeld();
    await tick;
    const after = jobs.store.require(jobId);
    for (const field of ['threadId', 'threadTitle', 'threadLink', 'lastRunId', 'state', 'workspaceRootHeldAt', 'workspaceResumeTokens'] as const) {
      assert.deepEqual(after[field], before[field], field);
    }
    assert.equal(jobs.store.hasProjectConflict(jobId), false);
    assert.deepEqual(jobs.store.recentEvents(jobId, 100), events);
    assert.equal(h.fake.launches.length, 1);
    db.exec('DROP TRIGGER synthetic_failure');
    const launched = h.fake.threadForJob(jobId);
    jobs.store.noteProjectConflict(jobId, { threadId: launched.threadId, threadTitle: before.title, lastRunId: launched.runs[0]!.runId });
    const committed = jobs.store.require(jobId);
    assert.equal(committed.threadId, launched.threadId);
    assert.equal(committed.state, 'failed');
    assert.equal(committed.workspaceRootHeldAt, null);
    assert.deepEqual(committed.workspaceResumeTokens, []);
    assert.equal(jobs.store.recentEvents(jobId, 100).filter((event) => event.type === 'project_identity_changed').length, 1);
  });
}

for (const detail of ['unchanged', 'unavailable', 'storage_failure'] as const) {
  test(`fresh project-aware monitoring persists the conflict without relying on ${detail} detail reads`, async (t) => {
    const h = await startJobHarness(t);
    const jobId = (await startJob(h.agent)).jobId;
    await h.tick();
    const thread = h.fake.threadForJob(jobId);
    h.fake.finishTurn(thread.threadId, 'Synthetic original final reply');
    thread.settled = true;
    await h.tick();
    const { jobs, db } = h.gw.services;
    h.fake.threadListPages.set(0, { projectId: null, threads: [{ threadId: thread.threadId, projectId: 'project-2',
      status: thread.status, settled: true, latestRunId: thread.runs.at(-1)!.runId, updatedAt: thread.updatedAt,
    }], nextCursor: null, total: 1 });
    if (detail === 'unavailable') h.fake.readFailures.set(thread.threadId, { code: 'unavailable', message: 'Synthetic unavailable' });
    if (detail === 'storage_failure') db.exec(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON job_project_conflicts
      BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;`);
    h.fake.reads.length = 0;
    await h.tickAfter(MINUTE);
    assert.equal(h.fake.reads.length, 0, 'an explicit summary conflict is evidence without a detail read');
    if (detail === 'storage_failure') {
      assert.equal(jobs.store.hasProjectConflict(jobId), false);
      assert.equal(jobs.store.require(jobId).state, 'idle');
      db.exec('DROP TRIGGER synthetic_failure');
      await h.tick();
    }
    assert.equal(jobs.store.hasProjectConflict(jobId), true);
    assert.equal(jobs.store.require(jobId).state, 'failed');
    assert.equal(jobs.store.require(jobId).latestMessageExcerpt, 'Synthetic original final reply');
  });
}

for (const action of ['work_status', 'work_cancel'] as const) {
  test(`${action} retains detected identity failure when its durable marker cannot be written`, async (t) => {
    const h = await startJobHarness(t);
    const jobId = (await startJob(h.agent)).jobId;
    await h.tick();
    const { db, config, jobs } = h.gw.services;
    setProjectAccess(db, h.agent.clientId, [projectGrant(config, 'pilot')]);
    h.fake.threadForJob(jobId).projectId = 'project-2';
    db.exec(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON job_project_conflicts
      BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;`);
    const result = await h.agent.callError(action, { jobId });
    assert.equal(result.code, action === 'work_status' ? 'insufficient_scope' : 'job_state_conflict');
    assert.equal(jobs.store.require(jobId).state, 'running');
    assert.equal(jobs.store.hasProjectConflict(jobId), false);
    assert.ok(!h.fake.calls.includes('t3_thread_interrupt'));
    db.exec('DROP TRIGGER synthetic_failure');
  });
}

for (const action of ['work_respond', 'standing_cancel', 'work_status', 'restricted_status_storage_failure'] as const) {
  test(`${action} rechecks identity after its pending-request read`, async (t) => {
    const h = await startJobHarness(t);
    let jobId: string;
    if (action === 'standing_cancel') {
      const thread = h.fake.launchDirect({ projectId: 'project-1', title: 'Synthetic standing thread', message: 'Synthetic task' });
      h.fake.finishTurn(thread.threadId, 'Synthetic original reply');
      jobId = (await h.gw.services.jobs.adopt({ project: 'pilot', threadId: thread.threadId })).job.id;
    } else {
      jobId = (await startJob(h.agent)).jobId;
      await h.tick();
    }
    const job = h.gw.services.jobs.store.require(jobId);
    const thread = h.fake.threads.get(job.threadId!)!;
    const requestId = h.fake.askQuestion(thread.threadId, [{ id: 'q', header: 'Synthetic', question: 'Synthetic question', options: [] }]);
    if (action === 'standing_cancel') thread.status = 'interrupted'; // Supported stopped thread with a retained question.
    await h.tickAfter(MINUTE);
    const statusAction = action === 'work_status' || action === 'restricted_status_storage_failure';
    if (action === 'restricted_status_storage_failure') {
      const { db, config } = h.gw.services;
      setProjectAccess(db, h.agent.clientId, [projectGrant(config, 'pilot')]);
      db.exec(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON job_project_conflicts
        BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;`);
    }
    const tool = statusAction ? 't3_pending_request_read' : 't3_pending_request_list';
    h.fake.holdResponses.add(tool);
    const call = h.agent.client.callTool({ name: action === 'standing_cancel' ? 'work_cancel' : statusAction ? 'work_status' : action,
      arguments: { jobId, ...(action === 'work_respond' ? { requestId, answers: {} } : {}) } });
    await h.fake.whenHeld(tool);
    thread.projectId = 'project-2';
    h.fake.holdResponses.delete(tool);
    h.fake.releaseHeld();
    const result = await call;
    if (action === 'work_status') {
      assert.notEqual(result.isError, true);
      const status = result.structuredContent as { state: string; pendingRequests: unknown[]; settled: boolean | null };
      assert.equal(status.state, 'failed');
      assert.deepEqual(status.pendingRequests, []);
      assert.equal(status.settled, null);
    } else assert.equal(result.isError, true);
    assert.equal(h.gw.services.jobs.store.hasProjectConflict(jobId), action !== 'restricted_status_storage_failure');
    if (action === 'restricted_status_storage_failure') {
      assert.equal(result.isError, true);
      assert.ok(JSON.stringify(result.content).includes('insufficient_scope'));
      assert.ok(!JSON.stringify(result.content).includes('Synthetic question'));
    }
    assert.equal(h.fake.responses.length, 0);
    assert.ok(!h.fake.calls.includes('t3_thread_interrupt'));
  });
}

for (const action of ['work_respond', 'work_cancel'] as const) {
  test(`${action} respects an ordinary terminal state change during its read preflight`, async (t) => {
    const h = await startJobHarness(t);
    const jobId = (await startJob(h.agent)).jobId;
    await h.tick();
    const thread = h.fake.threadForJob(jobId);
    const requestId = h.fake.askQuestion(thread.threadId, [{ id: 'q', header: 'Synthetic', question: 'Synthetic question', options: [] }]);
    await h.tick();
    const tool = action === 'work_respond' ? 't3_pending_request_list' : 't3_thread_read';
    h.fake.holdResponses.add(tool);
    const call = h.agent.callError(action, { jobId, ...(action === 'work_respond' ? { requestId, answers: {} } : {}) });
    await h.fake.whenHeld(tool);
    h.gw.services.jobs.store.transition(jobId, { from: ['needs_input'], to: 'cancelled' });
    h.fake.holdResponses.delete(tool);
    h.fake.releaseHeld();
    assert.equal((await call).code, 'job_state_conflict');
    assert.equal(h.gw.services.jobs.store.require(jobId).state, 'cancelled');
    assert.equal(h.fake.responses.length, 0);
    assert.ok(!h.fake.calls.includes('t3_thread_interrupt'));
    assert.equal(h.gw.services.jobs.store.hasProjectConflict(jobId), false);
  });
}

for (const change of ['new_question', 'idle', 'cancelled', 'project_conflict'] as const) {
  test(`answer completion preserves a concurrent ${change} observation`, async (t) => {
    const h = await startJobHarness(t);
    const jobId = (await startJob(h.agent)).jobId;
    await h.tick();
    const thread = h.fake.threadForJob(jobId);
    const requestId = h.fake.askQuestion(thread.threadId, [{ id: 'q', header: 'Synthetic', question: 'Synthetic question', options: [] }]);
    await h.tick();
    const store = h.gw.services.jobs.store;
    h.fake.holdResponses.add('t3_pending_request_respond');
    const call = h.agent.client.callTool({ name: 'work_respond', arguments: { jobId, requestId, answers: {} } });
    await h.fake.whenHeld('t3_pending_request_respond');
    if (change === 'project_conflict') store.noteProjectConflict(jobId);
    else store.transition(jobId, { from: ['needs_input'], to: change === 'new_question' ? 'needs_input' : change,
      changes: { pendingRequestIds: change === 'new_question' ? ['synthetic-new-request'] : [] } });
    const before = store.require(jobId);
    const events = store.recentEvents(jobId, 100);
    h.fake.holdResponses.delete('t3_pending_request_respond');
    h.fake.releaseHeld();
    const result = await call;
    assert.equal(result.isError === true, change === 'project_conflict');
    const after = store.require(jobId);
    assert.equal(after.state, before.state);
    assert.deepEqual(after.pendingRequestIds, before.pendingRequestIds);
    assert.equal(h.fake.responses.length, 1);
    if (change === 'cancelled' || change === 'project_conflict') assert.deepEqual(store.recentEvents(jobId, 100), events);
  });
}


test('an explicit summary from before a concurrent resume cannot end the newer generation', async (t) => {
  const h = await startJobHarness(t);
  const jobId = (await startJob(h.agent)).jobId;
  await h.tick();
  const thread = h.fake.threadForJob(jobId);
  h.fake.finishTurn(thread.threadId, 'Synthetic final reply');
  thread.settled = true;
  await h.tick();
  h.fake.threadListPages.set(0, { projectId: null, threads: [{ threadId: thread.threadId, projectId: 'project-2',
    status: thread.status, settled: true, latestRunId: thread.runs.at(-1)!.runId, updatedAt: thread.updatedAt,
  }], nextCursor: null, total: 1 });
  h.fake.holdResponses.add('t3_thread_list');
  const tick = h.tickAfter(MINUTE);
  await h.fake.whenHeld('t3_thread_list');
  await h.agent.call('work_continue', { jobId, message: 'Synthetic new turn', requestId: 'new-generation' });
  h.fake.holdResponses.delete('t3_thread_list');
  h.fake.releaseHeld();
  await tick;
  assert.equal(h.gw.services.jobs.store.hasProjectConflict(jobId), false);
  assert.equal(h.gw.services.jobs.store.require(jobId).state, 'running');
});

test('a quiet standing cancellation notices a new turn during its pending-request read', async (t) => {
  const h = await startJobHarness(t);
  const launched = h.fake.launchDirect({ projectId: 'project-1', title: 'Synthetic standing thread', message: 'Synthetic task' });
  h.fake.finishTurn(launched.threadId, 'Synthetic original reply');
  const jobId = (await h.gw.services.jobs.adopt({ project: 'pilot', threadId: launched.threadId })).job.id;
  h.fake.holdResponses.add('t3_pending_request_list');
  const call = h.agent.callError('work_cancel', { jobId });
  await h.fake.whenHeld('t3_pending_request_list');
  h.fake.userTurn(launched.threadId, 'Synthetic concurrent turn');
  h.fake.holdResponses.delete('t3_pending_request_list');
  h.fake.releaseHeld();
  assert.equal((await call).code, 'job_state_conflict');
  assert.equal(h.gw.services.jobs.store.hasProjectConflict(jobId), false);
  assert.ok(!h.fake.calls.includes('t3_thread_interrupt'));
});


test('an answer retains other verified pending requests before the watcher has recorded them', async (t) => {
  const h = await startJobHarness(t);
  const jobId = (await startJob(h.agent)).jobId;
  await h.tick();
  const thread = h.fake.threadForJob(jobId);
  const questions = [{ id: 'q', header: 'Synthetic', question: 'Synthetic question', options: [] }];
  const answeredId = h.fake.askQuestion(thread.threadId, questions);
  const retainedId = h.fake.askQuestion(thread.threadId, questions);
  assert.deepEqual(h.gw.services.jobs.store.require(jobId).pendingRequestIds, []);
  await h.agent.call('work_respond', { jobId, requestId: answeredId, answers: {} });
  assert.deepEqual(h.gw.services.jobs.store.require(jobId).pendingRequestIds, [retainedId]);
});

for (const failure of ['unenrolled', 'malformed_read'] as const) {
  test(`cancel retains deferred delivery for an unrelated ${failure} host failure`, async (t) => {
    const h = await startJobHarness(t);
    const jobId = (await startJob(h.agent)).jobId;
    await h.tick();
    const threadId = h.fake.threadForJob(jobId).threadId;
    if (failure === 'unenrolled') h.gw.services.db.prepare('DELETE FROM host_credentials WHERE host_id = ?').run('main');
    else h.fake.brokenReads.add(threadId);
    const result = await h.agent.call<{ outcome: string; delivered: boolean }>('work_cancel', { jobId });
    assert.equal(result.outcome, 'cancel_requested');
    assert.equal(result.delivered, false);
    assert.equal(h.gw.services.jobs.store.require(jobId).state, 'cancel_requested');
    assert.equal(h.gw.services.jobs.store.hasProjectConflict(jobId), false);
    assert.ok(!h.fake.calls.includes('t3_thread_interrupt'));
    if (failure === 'unenrolled') await h.gw.services.registry.enroll('main');
    else h.fake.brokenReads.delete(threadId);
    await h.tick();
    await h.tick();
    assert.equal(h.gw.services.jobs.store.require(jobId).state, 'cancelled');
  });
}

for (const failure of ['transport', 'malformed_read'] as const) {
  test(`a delivered answer is explicit when its following identity read has a ${failure} failure`, async (t) => {
    const h = await startJobHarness(t);
    const jobId = (await startJob(h.agent)).jobId;
    await h.tick();
    const thread = h.fake.threadForJob(jobId);
    const requestId = h.fake.askQuestion(thread.threadId, [{ id: 'q', header: 'Synthetic', question: 'Synthetic question', options: [] }]);
    await h.tick();
    const { jobs, db } = h.gw.services;
    jobs.store.transition(jobId, { from: ['needs_input'], to: 'idle' });
    db.prepare("UPDATE jobs SET workspace_kind = 'root', workspace_root_key = 'synthetic-root' WHERE id = ?").run(jobId);
    const events = jobs.store.recentEvents(jobId, 100);
    h.fake.holdResponses.add('t3_pending_request_respond');
    const answer = h.agent.callError('work_respond', { jobId, requestId, answers: {} });
    await h.fake.whenHeld('t3_pending_request_respond');
    if (failure === 'transport') h.fake.persistentStatus.set('t3_thread_read', 503);
    else h.fake.brokenReads.add(thread.threadId);
    h.fake.holdResponses.delete('t3_pending_request_respond');
    h.fake.releaseHeld();
    const result = await answer;
    assert.equal(result.code, failure === 'transport' ? 't3_response_lost' : 't3_invalid_response');
    assert.match(result.text, /T3 accepted the answer; it was delivered/);
    assert.match(result.text, /Do not send the answer again/);
    assert.equal(h.fake.responses.length, 1);
    assert.equal(thread.questions.has(requestId), false);
    assert.equal(jobs.store.require(jobId).state, 'idle', 'unconfirmed identity does not promote state');
    assert.equal(jobs.store.require(jobId).workspaceResumeObservationPending, true, 'acknowledgement owns the hold before verification');
    assert.deepEqual(jobs.store.require(jobId).workspaceResumeTokens, []);
    assert.equal(jobs.store.releaseStaleHolds('main', h.gw.clock() + 20 * MINUTE, 10 * MINUTE), 0);
    assert.notEqual(jobs.store.require(jobId).workspaceRootHeldAt, null);
    assert.deepEqual(jobs.store.recentEvents(jobId, 100), events);
    const later = jobs.store.reserveRoot(jobId, 'synthetic-later-attempt');
    if (later.kind !== 'held') throw Error('No later reservation');
    jobs.store.abandonResume(jobId, later.token);
    await h.tickAfter(20 * MINUTE);
    assert.equal(jobs.store.require(jobId).workspaceResumeObservationPending, true);
    assert.notEqual(jobs.store.require(jobId).workspaceRootHeldAt, null, 'unavailable verification cannot expire accepted ownership');
    h.fake.persistentStatus.delete('t3_thread_read');
    h.fake.brokenReads.delete(thread.threadId);
    await h.tickAfter(2 * MINUTE);
    assert.equal(jobs.store.require(jobId).state, 'running');
    assert.equal(jobs.store.require(jobId).workspaceResumeObservationPending, false, 'guarded observation transfers ownership to state');
    assert.notEqual(jobs.store.require(jobId).workspaceRootHeldAt, null);
    h.fake.finishTurn(thread.threadId, 'Synthetic completion');
    await h.tick();
    assert.equal(jobs.store.require(jobId).workspaceRootHeldAt, null);
  });
}


for (const storageFailure of [false, true]) {
  test(`an older pending list preserves questions recorded before answer delivery (storage failure: ${storageFailure})`, async (t) => {
    const h = await startJobHarness(t);
    const jobId = (await startJob(h.agent)).jobId;
    await h.tick();
    const thread = h.fake.threadForJob(jobId);
    const questions = [{ id: 'q', header: 'Synthetic', question: 'Synthetic question', options: [] }];
    const answeredId = h.fake.askQuestion(thread.threadId, questions);
    await h.tick();
    const { jobs, db } = h.gw.services;
    h.fake.holdResponses.add('t3_pending_request_list');
    t.after(() => h.fake.releaseHeld());
    const answer = h.agent.client.callTool({ name: 'work_respond', arguments: { jobId, requestId: answeredId, answers: {} } });
    await h.fake.whenHeld('t3_pending_request_list');
    const newerId = h.fake.askQuestion(thread.threadId, questions);
    jobs.store.transition(jobId, { from: ['needs_input'], to: 'needs_input', changes: { pendingRequestIds: [answeredId, newerId] } });
    const before = jobs.store.require(jobId);
    const events = jobs.store.recentEvents(jobId, 100);
    if (storageFailure) db.exec(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON job_events WHEN NEW.type = 'input_answered'
      BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;`);
    h.fake.holdResponses.delete('t3_pending_request_list');
    h.fake.releaseHeld();
    const result = await answer;
    assert.equal(result.isError === true, storageFailure);
    const after = jobs.store.require(jobId);
    assert.equal(after.state, 'needs_input');
    assert.deepEqual(after.pendingRequestIds, storageFailure ? [answeredId, newerId] : [newerId]);
    assert.equal(h.fake.responses.length, 1);
    if (storageFailure) {
      assert.deepEqual(after, { ...before, monitoringCheckedAt: null, monitoringGeneration: before.monitoringGeneration + 1 },
        'answer bookkeeping rolls back while retaining the pre-send monitoring wake');
      assert.deepEqual(jobs.store.recentEvents(jobId, 100), events);
      db.exec('DROP TRIGGER synthetic_failure');
      await h.tick();
      assert.deepEqual(jobs.store.require(jobId).pendingRequestIds, [newerId]);
    }
  });
}

async function settledIdentityFixture(t: TestContext) {
  const h = await startJobHarness(t);
  const jobId = (await startJob(h.agent)).jobId;
  await h.tick();
  const thread = h.fake.threadForJob(jobId);
  h.fake.finishTurn(thread.threadId, 'Synthetic final reply');
  thread.settled = true;
  await h.tick();
  const row = { threadId: thread.threadId, status: thread.status, settled: true,
    latestRunId: thread.runs.at(-1)!.runId, updatedAt: thread.updatedAt };
  return { ...h, jobId, row };
}

for (const duplicate of ['matching', 'older_shape'] as const) for (const page of ['same', 'next'] as const) {
  test(`monitoring retains an explicit conflict before a ${duplicate} duplicate on the ${page} page`, async (t) => {
    const h = await settledIdentityFixture(t);
    const conflicting = { ...h.row, projectId: 'project-2' };
    const ordinary = duplicate === 'matching' ? { ...h.row, projectId: 'project-1' } : h.row;
    h.fake.threadListPages.set(0, { projectId: null, threads: page === 'same' ? [conflicting, ordinary] : [conflicting],
      total: 2, nextCursor: page === 'same' ? null : 1 });
    if (page === 'next') h.fake.threadListPages.set(1, { projectId: null, threads: [ordinary], total: 2, nextCursor: null });
    h.fake.reads.length = 0;
    await h.tickAfter(MINUTE);
    assert.equal(h.gw.services.jobs.store.hasProjectConflict(h.jobId), true);
    assert.equal(h.gw.services.jobs.store.require(h.jobId).lastErrorCode, 'thread_project_changed');
    assert.equal(h.fake.reads.length, 0, 'a duplicate cannot force conflict proof back onto a detail read');
  });
}

test('monitoring retains duplicate-page conflict evidence across a failed store write', async (t) => {
  const h = await settledIdentityFixture(t);
  const { jobs, db } = h.gw.services;
  h.fake.threadListPages.set(0, { projectId: null, threads: [{ ...h.row, projectId: 'project-2' }], total: 2, nextCursor: 1 });
  h.fake.threadListPages.set(1, { projectId: null, threads: [h.row], total: 2, nextCursor: null });
  db.exec(`CREATE TRIGGER synthetic_failure BEFORE INSERT ON job_project_conflicts
    BEGIN SELECT RAISE(ABORT, 'synthetic storage failure'); END;`);
  await h.tickAfter(MINUTE);
  assert.equal(jobs.store.hasProjectConflict(h.jobId), false);
  assert.equal(jobs.store.require(h.jobId).state, 'idle');
  db.exec('DROP TRIGGER synthetic_failure');
  h.fake.threadListPages.set(0, { projectId: null, threads: [h.row], total: 1, nextCursor: null });
  await h.tickAfter(MINUTE);
  assert.equal(jobs.store.hasProjectConflict(h.jobId), true, 'the later ordinary snapshot cannot erase uncommitted conflict evidence');
});

test('a newer duplicate cannot make an explicit stale conflict fresh', async (t) => {
  const h = await settledIdentityFixture(t);
  const { jobs } = h.gw.services;
  h.fake.threadListPages.set(0, { projectId: null, threads: [{ ...h.row, projectId: 'project-2' }], total: 2, nextCursor: 1 });
  h.fake.threadListPages.set(1, { projectId: null, threads: [{ ...h.row, projectId: 'project-1' }], total: 2, nextCursor: null });
  h.fake.holdResponses.add('t3_thread_list');
  t.after(() => h.fake.releaseHeld());
  const tick = h.tickAfter(MINUTE);
  await h.fake.whenHeld('t3_thread_list');
  jobs.store.confirmMonitoring(jobs.store.require(h.jobId), h.gw.clock() + 1);
  h.gw.clock.advance(2);
  h.fake.holdResponses.delete('t3_thread_list');
  h.fake.releaseHeld();
  await tick;
  assert.equal(jobs.store.hasProjectConflict(h.jobId), false);
  assert.equal(jobs.store.require(h.jobId).state, 'idle');
});

for (const failure of ['unavailable', 'not_found', 'shape'] as const) for (const storageGuard of [false, true]) {
  test(`late ${failure} watcher failure preserves terminal project diagnostics (storage guard: ${storageGuard})`, async (t) => {
    const h = await startJobHarness(t);
    const jobId = (await startJob(h.agent)).jobId;
    await h.tick();
    const threadId = h.fake.threadForJob(jobId).threadId;
    const { jobs, db } = h.gw.services;
    if (failure === 'shape') h.fake.brokenReads.add(threadId);
    else h.fake.failuresAfterEffect.set('t3_thread_read', { code: failure, message: 'Synthetic late read failure' });
    h.fake.holdResponses.add('t3_thread_read');
    t.after(() => h.fake.releaseHeld());
    const tick = h.tick();
    await h.fake.whenHeld('t3_thread_read');
    jobs.store.noteProjectConflict(jobId);
    const terminal = jobs.store.require(jobId);
    const events = jobs.store.recentEvents(jobId, 100);
    if (storageGuard) db.exec(`CREATE TRIGGER synthetic_failure BEFORE UPDATE OF last_error_code ON jobs
      BEGIN SELECT RAISE(ABORT, 'synthetic stale write'); END;`);
    h.fake.holdResponses.delete('t3_thread_read');
    h.fake.releaseHeld();
    await tick;
    assert.deepEqual(jobs.store.require(jobId), terminal);
    assert.deepEqual(jobs.store.recentEvents(jobId, 100), events);
    assert.ok(!h.gw.logs.some((line) => line.includes('jobs.host_tick_failed') || line.includes('jobs.watch_failed')));
    if (storageGuard) db.exec('DROP TRIGGER synthetic_failure');
  });
}
