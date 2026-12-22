import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { prisma } from '../lib/prisma.js';
import { findTeacherId, loginBody } from '../test/helpers.js';

const app = createApp();

async function loginAdmin() {
  const agent = request.agent(app);
  const id = await findTeacherId(process.env.ADMIN_NAME!);
  await agent.post('/api/auth/login').send(await loginBody(id, process.env.ADMIN_INITIAL_PIN!));
  return agent;
}

afterEach(() => vi.restoreAllMocks());

describe('잘못된 번호와 예상하지 못한 오류', () => {
  it('주소의 번호가 올바르지 않으면 400 (서버가 멈추지 않는다)', async () => {
    const admin = await loginAdmin();
    for (const bad of ['abc', 'NaN', '0', '-1', '1.5', '1e3', '99999999999']) {
      const requests = [
        () => admin.put(`/api/teachers/${bad}`).send({ active: true }),
        () => admin.delete(`/api/teachers/${bad}`),
        () => admin.post(`/api/teachers/${bad}/reset-pin`),
        () => admin.get(`/api/teachers/${bad}/unavailable`),
        () => admin.delete(`/api/teachers/1/unavailable/${bad}`),
        () => admin.put(`/api/teachers/${bad}/weekday-exclusions`).send([]),
        () => admin.delete(`/api/special-days/${bad}`),
        () => admin.get(`/api/assignments/${bad}/candidates`),
        () => admin.delete(`/api/makeup/records/${bad}`),
        () => admin.delete(`/api/api-clients/${bad}`),
      ];
      for (const send of requests) expect((await send()).status).toBe(400);
    }
  });

  it('없는 교사의 불가일을 등록해 DB 오류가 나도 500으로 응답한다', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const admin = await loginAdmin();
    const res = await admin.post('/api/teachers/2000000000/unavailable').send({ date: '2046-01-02', reason: '출장' });
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: '요청 처리 중 오류가 발생했습니다.' });
  });

  it('로그인 확인 중 DB 오류가 나도 500으로 응답한다', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const admin = await loginAdmin();
    const original = prisma.teacher.findUnique;
    prisma.teacher.findUnique = (() => Promise.reject(new Error('db down'))) as unknown as typeof original;
    try {
      const res = await admin.get('/api/auth/me');
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain('db down');
    } finally {
      prisma.teacher.findUnique = original;
    }
  });

  it('깨진 JSON은 내부 정보 없이 400', async () => {
    const res = await request(app).post('/api/auth/login').set('Content-Type', 'application/json').send('{"name":');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: '요청 형식이 올바르지 않습니다.' });
  });
});

describe('보안 응답 헤더', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('기본 보안 헤더를 붙이고 서버 종류를 알리지 않는다', async () => {
    const { headers } = await request(app).get('/api/health');
    expect(headers['x-powered-by']).toBeUndefined();
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(headers['content-security-policy']).toContain("script-src 'self'");
    // http로 쓰는 서버에서는 https를 강제하지 않는다
    expect(headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
    expect(headers['strict-transport-security']).toBeUndefined();
  });

  it('HTTPS로 서비스하면 HSTS를 붙인다', async () => {
    vi.stubEnv('COOKIE_SECURE', 'true');
    const { headers } = await request(createApp()).get('/api/health');
    expect(headers['strict-transport-security']).toBe('max-age=31536000');
    expect(headers['content-security-policy']).toContain('upgrade-insecure-requests');
  });
});

describe('교사 수정·삭제 기록', () => {
  it('AuditLog에 남긴다', async () => {
    const admin = await loginAdmin();
    const { body } = await admin.post('/api/teachers').send({ name: `기록대상_${Date.now()}`, initialPin: '1111' });
    await admin.put(`/api/teachers/${body.id}`).send({ active: false });
    await admin.delete(`/api/teachers/${body.id}`);
    const logs = await prisma.auditLog.findMany({ orderBy: { id: 'desc' }, take: 2 });
    expect(logs.map((l) => [l.action, JSON.parse(l.target)])).toEqual([
      ['DELETE_TEACHER', { teacherId: body.id, name: body.name }],
      ['UPDATE_TEACHER', { teacherId: body.id, name: body.name, changes: { active: false } }],
    ]);
  });
});
