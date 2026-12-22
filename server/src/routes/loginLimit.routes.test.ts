import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import { hashPin } from '../auth/pin.js';
import { reserveLoginAttempt } from '../auth/loginLimiter.js';
import { prisma } from '../lib/prisma.js';

let seq = 0;
let app: ReturnType<typeof createApp>;

/** 테스트마다 다른 IP를 써서 앞 테스트의 실패 횟수가 섞이지 않게 한다. */
const nextIp = () => `198.51.100.${++seq}`;
const login = (ip: string, name: string, pin: string) =>
  request(app).post('/api/auth/login').set('X-Forwarded-For', ip).send({ name, pin });

beforeEach(() => {
  vi.stubEnv('TRUST_PROXY', '1');
  vi.stubEnv('LOGIN_IP_MAX_FAILURES', '3');
  app = createApp();
});
afterEach(() => vi.unstubAllEnvs());

describe('PIN 로그인 IP별 시도 제한', () => {
  it('여러 계정을 돌아가며 틀려도 한도를 넘으면 그 IP만 429로 막는다', async () => {
    const name = `IP제한_${Date.now()}`;
    await prisma.teacher.create({ data: { name, pinHash: await hashPin('1234') } });
    const ip = nextIp();
    for (const other of ['없는교사1', '없는교사2', '없는교사3']) expect((await login(ip, other, '0000')).status).toBe(401);

    const before = await prisma.accessLog.count();
    const blocked = await login(ip, name, '1234');
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    // 막힌 요청은 접속기록을 늘리지 않는다
    expect(await prisma.accessLog.count()).toBe(before);

    expect((await login(nextIp(), name, '1234')).status).toBe(200);
  });

  it('성공한 로그인은 세지 않는다', async () => {
    const name = `IP성공_${Date.now()}`;
    await prisma.teacher.create({ data: { name, pinHash: await hashPin('1234') } });
    const ip = nextIp();
    for (let i = 0; i < 5; i++) expect((await login(ip, name, '1234')).status).toBe(200);
  });

  it('PIN은 맞지만 Google 로그인을 안내받은 경우도 세지 않는다', async () => {
    const name = `IP연결_${Date.now()}`;
    await prisma.teacher.create({ data: { name, pinHash: await hashPin('1234'), email: `iplimit${Date.now()}@dsm.hs.kr` } });
    const ip = nextIp();
    for (let i = 0; i < 5; i++) expect((await login(ip, name, '1234')).status).toBe(403);
  });

  it('동시에 보낸 요청도 한도까지만 확인한다', async () => {
    const ip = nextIp();
    const res = await Promise.all(Array.from({ length: 10 }, () => login(ip, '없는교사', '0000')));
    expect(res.filter((r) => r.status === 401)).toHaveLength(3);
    expect(res.filter((r) => r.status === 429)).toHaveLength(7);
  });

  it('시간이 지나면 다시 시도할 수 있다', () => {
    vi.stubEnv('LOGIN_IP_WINDOW_MINUTES', '60');
    const ip = nextIp();
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) expect(reserveLoginAttempt(ip, t0).blocked).toBe(false);
    expect(reserveLoginAttempt(ip, t0 + 59 * 60_000).blocked).toBe(true);
    expect(reserveLoginAttempt(ip, t0 + 60 * 60_000).blocked).toBe(false);
  });
});
