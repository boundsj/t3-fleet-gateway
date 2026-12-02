import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { projectGrant, setProjectAccess } from '../src/oauth/projectAccess.ts';
import { changeThreadScopes } from '../src/oauth/threadScopes.ts';
import { MINUTE } from '../src/time.ts';
import { startJob, startJobHarness } from './helpers/jobs.ts';
import { tempDir } from './helpers/tmp.ts';

for (const origin of ['gateway', 'standing', 'adopted'] as const) {
  test(`a changed project refuses live reads and control for ${origin} jobs`, async (t) => {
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
    // Keep the caller unrestricted for this loop so every path must perform its own identity check.
    for (const [name, args] of [
      ['work_status', {}], ['work_messages', {}], ['work_continue', { requestId: 'resume', message: 'Synthetic follow-up' }],
      ['work_respond', { requestId: 'synthetic-question', answers: {} }], ['work_cancel', {}], ['work_settle', { requestId: 'settle' }],
    ] as const) {
      db.prepare('DELETE FROM job_project_conflicts WHERE job_id = ?').run(jobId); // Each path starts with unflagged synthetic evidence.
      assert.equal((await h.agent.callError(name, { jobId, ...args })).code, 'job_state_conflict', name);
    }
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
  for (const field of ['latestMessageExcerpt', 'readPosition', 'activityPosition', 'pendingRequestIds', 'pullRequests'] as const) {
    assert.deepEqual(after[field], before[field], field);
  }
  assert.equal(jobs.store.hasProjectConflict(jobId), true);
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
