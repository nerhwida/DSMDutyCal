import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { hashPin } from '../auth/pin.js';
import { accessLogKeepDays, pruneAccessLogs } from '../lib/accessLog.js';
import { prisma } from '../lib/prisma.js';
import { findTeacherId, loginBody } from '../test/helpers.js';

const app = createApp();
let seq = 0;

async function loginAs(name: string, pin: string) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send(await loginBody(await findTeacherId(name), pin));
  expect(res.status).toBe(200);
  return agent;
}
const loginAdmin = () => loginAs(process.env.ADMIN_NAME!, process.env.ADMIN_INITIAL_PIN!);

/** 이 함수를 부른 뒤 새로 생긴 기록만 돌려주는 함수를 만든다. */
async function watchLogs() {
  const last = await prisma.accessLog.findFirst({ orderBy: { id: 'desc' } });
  return () => prisma.accessLog.findMany({ where: { id: { gt: last?.id ?? 0 } }, orderBy: { id: 'asc' } });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('접속기록 남기기', () => {
  it('로그인 성공·실패·로그아웃을 IP와 함께 남긴다', async () => {
    const name = `접속기록_${++seq}_${Date.now()}`;
    const t = await prisma.teacher.create({ data: { name, pinHash: await hashPin('1234') } });
    const newLogs = await watchLogs();

    const agent = request.agent(app);
    await agent.post('/api/auth/login').send({ name, pin: '9876' });
    await agent.post('/api/auth/login').send({ name, pin: '1234' });
    await agent.post('/api/auth/logout');

    const logs = await newLogs();
    expect(logs.map((l) => [l.action, l.teacherId, l.teacherName, JSON.parse(l.detail)])).toEqual([
      ['LOGIN_FAILED', t.id, name, { method: 'PIN', reason: 'WRONG_PIN' }],
      ['LOGIN', t.id, name, { method: 'PIN' }],
      ['LOGOUT', t.id, name, {}],
    ]);
    expect(logs.every((l) => l.ip.includes('127.0.0.1'))).toBe(true);
    // 입력한 PIN은 어디에도 남지 않는다
    expect(JSON.stringify(logs)).not.toContain('9876');
  });

  it('등록되지 않은 이름은 입력한 값을 남기지 않는다', async () => {
    const newLogs = await watchLogs();
    await request(app).post('/api/auth/login').send({ name: '없는이름135790', pin: '1234' });
    const logs = await newLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ action: 'LOGIN_FAILED', teacherId: null });
    expect(JSON.stringify(logs)).not.toContain('135790');
  });

  it('교사 목록 조회는 관리자·학년부장만 남긴다 (일반 교사에게는 다른 교사의 개인정보가 가지 않는다)', async () => {
    const [admin, head, teacher] = [await loginAdmin(), await loginAs('2학년부장', '2222'), await loginAs('평교사', '4444')];
    const newLogs = await watchLogs();
    for (const agent of [admin, head, teacher]) await agent.get('/api/teachers');
    expect((await newLogs()).map((l) => [l.action, l.teacherName])).toEqual([
      ['VIEW_TEACHERS', process.env.ADMIN_NAME],
      ['VIEW_TEACHERS', '2학년부장'],
    ]);
  });

  it('백업 내려받기를 남긴다', async () => {
    const admin = await loginAdmin();
    const newLogs = await watchLogs();
    expect((await admin.get('/api/backup')).status).toBe(200);
    const logs = await newLogs();
    expect(logs.map((l) => l.action)).toEqual(['DOWNLOAD_BACKUP']);
    expect(JSON.parse(logs[0].detail).fileName).toMatch(/^dutycal-backup-.*\.db$/);
  });

  it('기록 저장에 실패해도 로그인은 된다', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Prisma 모델은 Proxy라 vi.spyOn으로는 원래대로 되돌려지지 않으므로 직접 바꿔 끼운다
    const original = prisma.accessLog.create;
    prisma.accessLog.create = (() => Promise.reject(new Error('disk full'))) as unknown as typeof original;
    try {
      await loginAs('평교사', '4444');
    } finally {
      prisma.accessLog.create = original;
    }
  });

  it('프록시를 신뢰하도록 설정하면 X-Forwarded-For의 주소를 남긴다', async () => {
    vi.stubEnv('TRUST_PROXY', '1');
    const newLogs = await watchLogs();
    await request(createApp())
      .post('/api/auth/login')
      .set('X-Forwarded-For', '203.0.113.7')
      .send({ name: '평교사', pin: '4444' });
    expect((await newLogs())[0].ip).toBe('203.0.113.7');
  });
});

describe('GET /api/access-logs', () => {
  it('관리자만 볼 수 있다', async () => {
    const url = '/api/access-logs?from=2040-01-01&to=2040-01-01';
    expect((await request(app).get(url)).status).toBe(401);
    expect((await (await loginAs('2학년부장', '2222')).get(url)).status).toBe(403);
    expect((await (await loginAdmin()).get(url)).status).toBe(200);
  });

  it('Asia/Seoul 날짜와 종류로 거른다', async () => {
    const row = (createdAt: string, action: string) => ({ createdAt: new Date(createdAt), action, teacherName: 'x', ip: '', detail: '{}' });
    await prisma.accessLog.createMany({
      data: [
        row('2040-05-09T14:59:59Z', 'LOGIN'), // 서울 5/9 23:59:59
        row('2040-05-09T15:00:00Z', 'LOGIN'), // 서울 5/10 00:00
        row('2040-05-10T14:59:59Z', 'LOGOUT'), // 서울 5/10 23:59:59
        row('2040-05-10T15:00:00Z', 'LOGIN'), // 서울 5/11 00:00
      ],
    });
    const admin = await loginAdmin();
    const get = async (extra = '') => (await admin.get(`/api/access-logs?from=2040-05-10&to=2040-05-10${extra}`)).body;
    expect((await get()).rows.map((r: { action: string }) => r.action)).toEqual(['LOGOUT', 'LOGIN']);
    expect((await get('&action=LOGIN')).total).toBe(1);
    expect((await get('&page=2')).rows).toEqual([]);
  });

  it('조건이 잘못되면 400', async () => {
    const admin = await loginAdmin();
    for (const q of ['', '?from=2040-01-01', '?from=2040-13-45&to=2040-13-45', '?from=2040-01-01&to=2040-01-01&action=NOPE']) {
      expect((await admin.get(`/api/access-logs${q}`)).status).toBe(400);
    }
  });
});

describe('접속기록 보관 기간', () => {
  it('기본 730일이고 365일보다 짧게는 줄일 수 없다', () => {
    vi.stubEnv('ACCESS_LOG_KEEP_DAYS', '');
    expect(accessLogKeepDays()).toBe(730);
    vi.stubEnv('ACCESS_LOG_KEEP_DAYS', '30');
    expect(accessLogKeepDays()).toBe(365);
    vi.stubEnv('ACCESS_LOG_KEEP_DAYS', '1000');
    expect(accessLogKeepDays()).toBe(1000);
  });

  it('보관 기간이 지난 기록만 지운다', async () => {
    const make = (createdAt: string) =>
      prisma.accessLog.create({ data: { createdAt: new Date(createdAt), action: 'LOGIN', teacherName: 'x', ip: '', detail: '{}' } });
    const old = await make('2001-01-01T00:00:00Z');
    const recent = await make('2003-01-01T00:00:00Z');
    expect(await pruneAccessLogs(new Date('2003-02-01T00:00:00Z'))).toBe(1);
    const left = await prisma.accessLog.findMany({ where: { id: { in: [old.id, recent.id] } } });
    expect(left.map((l) => l.id)).toEqual([recent.id]);
  });
});
