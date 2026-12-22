import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { hashPin } from '../auth/pin.js';
import { destroyTeacherSessions } from '../auth/prismaSessionStore.js';
import { prisma } from '../lib/prisma.js';

const app = createApp();
let seq = 0;
let consent: string | undefined;

beforeAll(() => {
  consent = process.env.EMAIL_CONSENT_REQUIRED;
  process.env.EMAIL_CONSENT_REQUIRED = 'false';
});
afterAll(() => {
  if (consent === undefined) delete process.env.EMAIL_CONSENT_REQUIRED;
  else process.env.EMAIL_CONSENT_REQUIRED = consent;
});

async function teacher(prefix: string, isAdmin = false) {
  const name = `${prefix}_${++seq}_${Date.now()}`;
  const t = await prisma.teacher.create({ data: { name, pinHash: await hashPin('1234'), isAdmin } });
  return { id: t.id, name };
}

async function signIn(name: string, pin = '1234') {
  const agent = request.agent(app);
  expect((await agent.post('/api/auth/login').send({ name, pin })).status).toBe(200);
  return agent;
}

const me = async (agent: request.Agent) => (await agent.get('/api/auth/me')).status;

describe('계정을 바꾸면 이미 로그인한 세션을 끝낸다', () => {
  it('관리자가 Google 연결을 해제하면 그 교사만 로그아웃된다', async () => {
    const [admin, t, other] = [await teacher('세션관리', true), await teacher('세션대상'), await teacher('세션다른')];
    const [a, s, o] = [await signIn(admin.name), await signIn(t.name), await signIn(other.name)];
    expect((await a.delete(`/api/teachers/${t.id}/email`)).status).toBe(200);
    expect([await me(s), await me(o), await me(a)]).toEqual([401, 200, 200]);
  });

  it('PIN을 초기화하거나 비활성화해도 로그아웃된다', async () => {
    const admin = await signIn((await teacher('세션관리', true)).name);
    const t = await teacher('세션초기화');
    const first = await signIn(t.name);
    const { newPin } = (await admin.post(`/api/teachers/${t.id}/reset-pin`)).body;
    expect(await me(first)).toBe(401);

    const second = await signIn(t.name, newPin);
    await admin.put(`/api/teachers/${t.id}`).send({ active: false });
    await admin.put(`/api/teachers/${t.id}`).send({ active: true });
    expect(await me(second)).toBe(401);
  });

  it('본인이 PIN을 바꾸면 지금 화면은 남고 다른 기기는 로그아웃된다', async () => {
    const t = await teacher('세션변경');
    const [mine, otherDevice] = [await signIn(t.name), await signIn(t.name)];
    expect((await mine.put('/api/auth/pin').send({ currentPin: '1234', newPin: '5678' })).status).toBe(200);
    expect([await me(mine), await me(otherDevice)]).toEqual([200, 401]);
  });

  it('pinOnly면 Google로 로그인한 세션은 남긴다', async () => {
    const t = await teacher('세션구글');
    const row = (loginMethod: string) => {
      const sid = `test-${loginMethod}-${t.id}`;
      const data = JSON.stringify({ cookie: {}, teacherId: t.id, loginMethod });
      return prisma.session.create({ data: { sid, data, expiresAt: new Date(Date.now() + 60_000) } });
    };
    const [pin, google] = [await row('PIN'), await row('GOOGLE')];
    await destroyTeacherSessions([t.id], { pinOnly: true });
    expect(await prisma.session.findUnique({ where: { sid: pin.sid } })).toBeNull();
    expect(await prisma.session.findUnique({ where: { sid: google.sid } })).not.toBeNull();
  });
});

describe('PIN 재확인 횟수 제한', () => {
  it('5번 틀리면 맞는 PIN도 잠시 받지 않고, 다른 재확인에도 함께 적용된다', async () => {
    const t = await teacher('재확인', true);
    const agent = await signIn(t.name);
    for (let i = 0; i < 5; i++) {
      expect((await agent.put('/api/auth/pin').send({ currentPin: '9999', newPin: '5678' })).status).toBe(401);
    }
    expect((await agent.put('/api/auth/pin').send({ currentPin: '1234', newPin: '5678' })).status).toBe(429);
    expect((await agent.post('/api/teachers/reset-pin-all').send({ adminPin: '1234' })).status).toBe(429);
    const restore = await agent
      .post('/api/backup/restore')
      .set('X-Admin-Pin', '1234')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('x'));
    expect(restore.status).toBe(429);
  });

  it('맞게 입력하면 횟수가 초기화된다', async () => {
    const agent = await signIn((await teacher('재확인')).name);
    const change = (currentPin: string, newPin: string) => agent.put('/api/auth/pin').send({ currentPin, newPin });
    for (let i = 0; i < 4; i++) expect((await change('9999', '5678')).status).toBe(401);
    expect((await change('1234', '5678')).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await change('9999', '1234')).status).toBe(401);
    expect((await change('5678', '1234')).status).toBe(200);
  });
});
