import type { Request } from 'express';
import { prisma } from './prisma.js';
import type { AccessAction } from './enums.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_KEEP_DAYS = 730;
const MIN_KEEP_DAYS = 365;

interface AccessEntry {
  action: AccessAction;
  /** 확인된 교사. id가 없으면 이름만 남긴다. */
  teacher: { id: number | null; name: string };
  detail?: Record<string, unknown>;
}

/** 접속기록을 남긴다. 기록에 실패해도 로그인·조회는 계속되어야 하므로 예외를 던지지 않는다 (서버 로그에만 남김). */
export async function recordAccess(req: Request, { action, teacher, detail = {} }: AccessEntry): Promise<void> {
  try {
    await prisma.accessLog.create({
      data: {
        action,
        teacherId: teacher.id,
        teacherName: teacher.name,
        ip: req.ip ?? '',
        detail: JSON.stringify(detail),
      },
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[access-log] 접속기록 저장 실패:', err);
  }
}

/**
 * 로그인 실패 기록. 이름 칸에 PIN 등을 잘못 넣는 경우가 있어, 등록된 이름일 때만 이름을 남긴다.
 * 동명이인이면 누구인지 알 수 없으므로 이름만 남기고 id는 비운다.
 */
export async function recordLoginFailure(
  req: Request,
  input: { method: 'PIN' | 'GOOGLE'; reason: string; name?: string; teacher?: { id: number; name: string } },
): Promise<void> {
  let teacher: AccessEntry['teacher'] = input.teacher ?? { id: null, name: '(확인되지 않음)' };
  if (input.name) {
    const found = await prisma.teacher.findMany({ where: { name: input.name }, select: { id: true, name: true } });
    if (found.length > 0) teacher = { id: found.length === 1 ? found[0].id : null, name: found[0].name };
  }
  await recordAccess(req, { action: 'LOGIN_FAILED', teacher, detail: { method: input.method, reason: input.reason } });
}

/** 접속기록 보관 일수. 기본 2년이며, 1년보다 짧게는 줄일 수 없다. */
export function accessLogKeepDays(): number {
  const n = Number(process.env.ACCESS_LOG_KEEP_DAYS || DEFAULT_KEEP_DAYS);
  return Number.isInteger(n) ? Math.max(n, MIN_KEEP_DAYS) : DEFAULT_KEEP_DAYS;
}

/** 보관 기간이 지난 접속기록을 지운다. */
export async function pruneAccessLogs(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - accessLogKeepDays() * DAY_MS);
  const { count } = await prisma.accessLog.deleteMany({ where: { createdAt: { lt: before } } });
  return count;
}

/** 서버 시작 시 1회 + 매일 정리한다. 실패해도 서버는 계속 동작한다. */
export function startAccessLogCleanup(intervalMs = DAY_MS) {
  const run = () =>
    pruneAccessLogs().catch((err) => {
      // eslint-disable-next-line no-console
      console.error('[access-log] 오래된 접속기록 정리 실패:', err);
    });
  void run();
  return setInterval(run, intervalMs).unref();
}
