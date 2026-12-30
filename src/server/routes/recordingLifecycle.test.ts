import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import { S3Client } from '@aws-sdk/client-s3';

test('Exam and Practice enforce a continuous S3 manifest, grace and tenant capability', async t => {
  const root = process.cwd();
  const dir = fs.mkdtempSync(path.join(root, 'recording-test-'));
  process.chdir(dir);

  delete process.env.DATABASE_URL;
  Object.assign(process.env, {
    NODE_ENV: 'test', USE_SQLITE: 'true', S3_RECORDINGS_BUCKET: 'recording-fixture',
    JWT_SECRET: crypto.randomUUID(), AWS_ACCESS_KEY_ID: 'fixture', AWS_SECRET_ACCESS_KEY: crypto.randomUUID(),
  });
  const { default: db } = await import('../db/postgres.js');
  const { default: control } = await import('../db/controlPlane.js');
  await db.initDatabase();
  let modes = 's3,local';
  t.mock.method(control, 'query', async () => ({ rows: [{ allowed_record_modes: modes, recording_retention_days: 30 }] }));
  let size = 0;
  t.mock.method(S3Client.prototype, 'send', async () => ({ ContentLength: size }));
  const { default: student } = await import('./student.js');
  const { cache } = await import('../cache.js');
  const enqueue = t.mock.method(cache, 'addToQueue', () => 'fixture');
  const app = express();
  app.use(express.json(), student);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    server.close();
    cache.destroy();
    await db.closeDatabase();
    process.chdir(root);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => server.once('listening', () => resolve(null)));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const endpoint = 'http://127.0.0.1:' + addr.port;
  const request = (id: number, route: string, body?: object) => fetch(endpoint + route, {
    headers: { Authorization: 'Bearer ' + jwt.sign({ studentId: id, batchId: id, jti: 'current' }, process.env.JWT_SECRET!),
      'Content-Type': 'application/json' },
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
  });
  await db.query("INSERT INTO practice_exams (id,name,content_html,content_plain) VALUES (1,'Lab','Lab','Lab')");
  for (const id of [1, 2, 3]) {
    const started = new Date(Date.now() - 60000).toISOString();
    const deadline = new Date(Date.now() + (id === 3 ? -1000 : 60000)).toISOString();
    await db.query("INSERT INTO batches (id,name,start_time,end_time,duration,record_mode,practice_exam_id) VALUES (?,'Sample',?,?,2,'s3',?)",
      [id, started, deadline, id === 1 ? 1 : null]);
    await db.query("INSERT INTO students (id,batch_id,email,access_code,status,exam_started_at,exam_deadline,active_jti) VALUES (?,?,?,?,'in_progress',?,?,'current')",
      [id, id, id + '@example.invalid', 'fixture-' + id, started, deadline]);
    if (id === 1) await db.query('INSERT INTO practice_submissions (student_id,practice_exam_id) VALUES (1,1)');
    if (id === 1) {
      assert.equal((await request(id, '/practice/answer', { answer: 'latest' })).status, 200);
      const overlay = await request(id, '/violation', { type: 'extension_overlay' });
      const review = await overlay.json() as { forensic_only: boolean; total_violations: number };
      assert.equal(review.forensic_only, true);
      assert.equal(review.total_violations, 0);
    }
    const submit = id === 1 ? '/practice/submit' : '/exam/submit';
    const part = { partIndex: 0 };
    if (id !== 3) assert.equal((await request(id, submit, {})).status, 409);
    const signed = await request(id, '/exam/recording-url', part);
    assert.equal(signed.status, 200);
    const { url } = await signed.json() as { url: string };
    assert.equal(new URL(url).pathname, '/recordings/' + id + '/' + id + '/part000.webm');
    assert.equal(new URL(url).searchParams.has('x-amz-checksum-crc32'), false);
    size = 0;
    assert.equal((await request(id, '/exam/recording-complete', part)).status, 422);
    size = 800;
    assert.equal((await request(id, '/exam/recording-complete', part)).status, 200);
    assert.equal((await request(id, '/exam/recording-complete', part)).status, 200);
    assert.equal((await request(id, '/exam/recording-url', part)).status, 409);
    if (id === 1) {
      const resume = await request(id, '/practice');
      const data = await resume.json() as { recording: { nextPartIndex: number } };
      assert.equal(data.recording.nextPartIndex, 1);
    }
    assert.equal((await request(id, '/exam/recording-finalize', { finalPartIndex: 1 })).status, 409);
    modes = 'local';
    assert.equal((await request(id, '/exam/recording-url', { partIndex: 1 })).status, 403);
    modes = 'local,s3';
    assert.equal((await request(id, '/exam/recording-finalize', { finalPartIndex: 0 })).status, 200);
    assert.equal((await request(id, submit, {})).status, 200);
    assert.equal((await request(id, submit, {})).status, 200);
    const row = (await db.query('SELECT * FROM students WHERE id = ?', [id])).rows[0];
    assert.equal(row.status, 'submitted');
    assert.ok(row.recording_finalized_at);
    assert.equal(Number(row.recording_incomplete), 0);
    if (id === 3) assert.equal(row.submit_reason, 'timeout');
    if (id === 1) {
      assert.equal((await request(id, '/practice/answer', { answer: 'late' })).status, 404);
      const answer = (await db.query('SELECT answer FROM practice_submissions WHERE student_id = ?', [id])).rows[0];
      assert.equal(answer.answer, 'latest');
    }
  }
  assert.equal(enqueue.mock.callCount(), 1);
  assert.equal(enqueue.mock.calls[0].arguments[2], 'practice');
});
