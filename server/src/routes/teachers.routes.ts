import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { generatePin, hashPin } from '../auth/pin.js';
import { confirmOwnPin, PIN_CONFIRM_BLOCKED_MESSAGE } from '../auth/pinConfirm.js';
import { destroyTeacherSessions } from '../auth/prismaSessionStore.js';
import { recordAudit } from '../lib/audit.js';
import { recordAccess } from '../lib/accessLog.js';
import {
  dateRangeQuerySchema,
  gradeSchema,
  pinSchema,
  weekdayExclusionReasonSchema,
  weekdaySchema,
} from '../lib/validation.js';
import {
  requireAdmin,
  requireAuth,
  requireGradeScope,
  requireScheduleManager,
  requireSelfOrAdmin,
} from '../permissions/middleware.js';
import { handle, validateIdParams } from '../lib/http.js';
import { listTeacherAssignments } from '../services/assignmentService.js';
import { getRotationStatus } from '../services/schedulerService.js';

export const teachersRouter = Router();

teachersRouter.use(requireAuth);
validateIdParams(teachersRouter);

/** GET /api/teachers — 교사 관리 화면용 전체 목록 (활성/비활성 포함, 로그인만 하면 조회 가능). */
teachersRouter.get('/', handle(async (req, res) => {
  const teachers = await prisma.teacher.findMany({
    // 관리자가 맨 앞, 나머지는 이름 오름차순.
    orderBy: [{ isAdmin: 'desc' }, { name: 'asc' }, { id: 'asc' }],
    include: {
      teacherGrades: true,
      weekdayExclusions: true,
      unavailableDates: { orderBy: { date: 'asc' } },
      statsExclusions: { orderBy: [{ year: 'asc' }, { month: 'asc' }] },
      gradeHead: true,
    },
  });
  const viewer = req.user!;
  const isGradeHead = viewer.gradeHeadOf.length > 0;
  // 다른 교사의 개인정보가 포함되는 조회(관리자·학년부장)만 접속기록에 남긴다.
  if (isGradeHead) await recordAccess(req, { action: 'VIEW_TEACHERS', teacher: viewer, detail: { count: teachers.length } });
  res.json(
    // pinHash와 로그인 잠금 정보는 절대 클라이언트로 내려보내지 않는다.
    // 이메일과 감독 불가일 사유(개인정보)는 관리자와 본인에게만 보인다. 이메일은 나머지에게 등록 여부만,
    // 감독 불가일은 학년부장에게 날짜만 보내고 일반 교사에게는 보내지 않는다.
    teachers.map(
      ({ pinHash: _pinHash, failedLoginCount: _failed, lockedUntil: _locked, email, emailConsentAt, unavailableDates, ...t }) => {
        const common = { ...t, hasEmail: email !== null };
        if (viewer.isAdmin || t.id === viewer.id) return { ...common, email, emailConsentAt, unavailableDates };
        return {
          ...common,
          unavailableDates: isGradeHead ? unavailableDates.map(({ reason: _reason, ...u }) => u) : [],
        };
      },
    ),
  );
}));

const createTeacherSchema = z.object({
  name: z.string().min(1, '이름을 입력해주세요.'),
  initialPin: pinSchema,
  sortOrder: z.number().int().optional(),
});

/** POST /api/teachers — 교사 등록 (ADMIN). */
teachersRouter.post('/', requireAdmin, handle(async (req, res) => {
  const parsed = createTeacherSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? '입력값이 올바르지 않습니다.' });
  }
  const { name, initialPin, sortOrder } = parsed.data;
  const pinHash = await hashPin(initialPin);
  const teacher = await prisma.teacher.create({
    data: { name, pinHash, mustChangePin: true, active: true, sortOrder: sortOrder ?? 0 },
  });
  await recordAudit(req.user!.id, 'CREATE_TEACHER', { teacherId: teacher.id, name: teacher.name });
  const { pinHash: _pinHash, ...safeTeacher } = teacher;
  res.status(201).json(safeTeacher);
}));

const updateTeacherSchema = z.object({
  name: z.string().min(1).optional(),
  active: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

/** PUT /api/teachers/:id — 교사 정보 수정/비활성화 (ADMIN). */
teachersRouter.put('/:id', requireAdmin, handle(async (req, res) => {
  const id = Number(req.params.id);
  const parsed = updateTeacherSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: '입력값이 올바르지 않습니다.' });
  }
  const existing = await prisma.teacher.findUnique({ where: { id } });
  if (!existing) {
    return res.status(404).json({ error: '해당 교사를 찾을 수 없습니다.' });
  }
  const teacher = await prisma.teacher.update({ where: { id }, data: parsed.data });
  if (parsed.data.active === false) await destroyTeacherSessions([id]);
  await recordAudit(req.user!.id, 'UPDATE_TEACHER', { teacherId: id, name: existing.name, changes: parsed.data });
  const { pinHash: _pinHash, ...safeTeacher } = teacher;
  res.json(safeTeacher);
}));

/** DELETE /api/teachers/:id — 감독 기록이 없는 교사만 완전 삭제 가능 (ADMIN). */
teachersRouter.delete('/:id', requireAdmin, handle(async (req, res) => {
  const id = Number(req.params.id);
  const teacher = await prisma.teacher.findUnique({ where: { id } });
  if (!teacher) {
    return res.status(404).json({ error: '해당 교사를 찾을 수 없습니다.' });
  }

  const gradeHead = await prisma.gradeHead.findFirst({ where: { teacherId: id } });
  if (gradeHead) {
    return res
      .status(409)
      .json({ error: `${gradeHead.grade}학년 학년부장으로 지정되어 있습니다. 먼저 학년부장을 변경해주세요.` });
  }

  const hasHistory = await prisma.assignment.findFirst({
    where: { OR: [{ teacherId: id }, { originalTeacherId: id }] },
  });
  if (hasHistory) {
    return res
      .status(409)
      .json({ error: '감독 기록이 있는 교사는 삭제할 수 없습니다. 비활성화를 사용해주세요.' });
  }

  await prisma.$transaction([
    prisma.teacherGrade.deleteMany({ where: { teacherId: id } }),
    prisma.teacherWeekdayExclusion.deleteMany({ where: { teacherId: id } }),
    prisma.teacherUnavailableDate.deleteMany({ where: { teacherId: id } }),
    prisma.teacherStatsExclusion.deleteMany({ where: { teacherId: id } }),
    prisma.initialCount.deleteMany({ where: { teacherId: id } }),
    prisma.teacher.delete({ where: { id } }),
  ]);
  await recordAudit(req.user!.id, 'DELETE_TEACHER', { teacherId: id, name: teacher.name });
  res.json({ ok: true });
}));

const resetPinSchema = z.object({ newPin: pinSchema.optional() });

const resetAllSchema = z.object({
  adminPin: z.string().min(1, '관리자 PIN을 입력해주세요.'),
});

/**
 * POST /api/teachers/reset-pin-all — 관리자를 뺀 교사 전원의 PIN을 교사마다 다른 임의 6자리로 초기화 (ADMIN, 본인 PIN 재확인).
 * 새 PIN 목록은 이 응답에서 한 번만 보여 준다 (DB에는 해시만 남는다). 모두 다음 로그인 때 PIN 변경이 강제되고(mustChangePin), 로그인 실패 잠금도 풀린다.
 */
teachersRouter.post(
  '/reset-pin-all',
  requireAdmin,
  handle(async (req, res) => {
    const parsed = resetAllSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? '입력값이 올바르지 않습니다.' });
    const confirmed = await confirmOwnPin(req.user!.id, parsed.data.adminPin);
    if (confirmed === 'BLOCKED') return res.status(429).json({ error: PIN_CONFIRM_BLOCKED_MESSAGE });
    if (confirmed === 'WRONG') {
      return res.status(401).json({ error: '관리자 PIN이 올바르지 않습니다.' });
    }
    const teachers = await prisma.teacher.findMany({
      where: { isAdmin: false },
      orderBy: [{ active: 'desc' }, { name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, active: true },
    });
    const pins: { id: number; name: string; active: boolean; pin: string }[] = [];
    const updates = [];
    for (const t of teachers) {
      const pin = generatePin();
      pins.push({ ...t, pin });
      updates.push(
        prisma.teacher.update({
          where: { id: t.id },
          data: { pinHash: await hashPin(pin), mustChangePin: true, failedLoginCount: 0, lockedUntil: null },
        }),
      );
    }
    // 중간에 실패해 일부만 바뀌면 누구의 PIN이 바뀌었는지 알 수 없으므로 한꺼번에 반영한다.
    await prisma.$transaction(updates);
    await destroyTeacherSessions(teachers.map((t) => t.id), { pinOnly: true });
    await recordAudit(req.user!.id, 'RESET_PIN', { all: true, count: pins.length });
    res.set('Cache-Control', 'no-store').json({ ok: true, count: pins.length, pins });
  }),
);

/** POST /api/teachers/:id/reset-pin — PIN 초기화 (ADMIN). */
teachersRouter.post('/:id/reset-pin', requireAdmin, handle(async (req, res) => {
  const id = Number(req.params.id);
  const parsed = resetPinSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({ error: 'PIN 형식이 올바르지 않습니다.' });
  }
  const teacher = await prisma.teacher.findUnique({ where: { id } });
  if (!teacher) {
    return res.status(404).json({ error: '해당 교사를 찾을 수 없습니다.' });
  }

  const newPin = parsed.data.newPin ?? generatePin();
  const pinHash = await hashPin(newPin);
  await prisma.teacher.update({
    where: { id },
    data: { pinHash, mustChangePin: true, failedLoginCount: 0, lockedUntil: null },
  });
  // 관리자 본인의 PIN을 초기화한 경우 지금 쓰는 화면은 남긴다.
  await destroyTeacherSessions([id], { pinOnly: true, exceptSid: req.sessionID });
  await recordAudit(req.user!.id, 'RESET_PIN', { teacherId: id });
  res.set('Cache-Control', 'no-store').json({ ok: true, newPin });
}));

/**
 * DELETE /api/teachers/:id/email — 교사의 Google 계정 연결 해제 (ADMIN). 잘못 연결했거나 계정에 문제가 있을 때,
 * 그 교사는 다시 PIN으로 로그인해 동의·연결을 새로 한다. 본인 철회(DELETE /api/me/email)와 같은 감사 로그를 남긴다.
 */
teachersRouter.delete(
  '/:id/email',
  requireAdmin,
  handle(async (req, res) => {
    const id = Number(req.params.id);
    const teacher = await prisma.teacher.findUnique({ where: { id } });
    if (!teacher) return res.status(404).json({ error: '해당 교사를 찾을 수 없습니다.' });
    await prisma.teacher.update({ where: { id }, data: { email: null, emailConsentAt: null } });
    // 이미 로그인한 세션이 남아 있으면 그 세션에서 다른 Google 계정을 바로 연결할 수 있으므로 모두 끝낸다.
    await destroyTeacherSessions([id]);
    await recordAudit(req.user!.id, 'WITHDRAW_EMAIL', { teacherId: id, email: teacher.email, byAdmin: true });
    res.json({ ok: true });
  }),
);

const teacherGradeSchema = z.object({
  grade: gradeSchema,
  canWeekday: z.boolean(),
  canFriday: z.boolean(),
});

/**
 * PUT /api/teachers/:id/grades — 학년별 감독 가능 여부 (ADMIN, 해당 학년부장).
 * body.grade로 대상 학년을 지정하므로 requireGradeScope는 body를 읽는다.
 */
teachersRouter.put(
  '/:id/grades',
  requireGradeScope((req) => teacherGradeSchema.safeParse(req.body).data?.grade),
  handle(async (req, res) => {
    const teacherId = Number(req.params.id);
    const parsed = teacherGradeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: '입력값이 올바르지 않습니다.' });
    }
    const { grade, canWeekday, canFriday } = parsed.data;

    const teacher = await prisma.teacher.findUnique({ where: { id: teacherId } });
    if (!teacher) {
      return res.status(404).json({ error: '해당 교사를 찾을 수 없습니다.' });
    }

    const existingCount = await prisma.teacherGrade.count({ where: { grade } });
    const result = await prisma.teacherGrade.upsert({
      where: { teacherId_grade: { teacherId, grade } },
      update: { canWeekday, canFriday },
      create: {
        teacherId,
        grade,
        canWeekday,
        canFriday,
        weekdayOrder: existingCount + 1,
        fridayOrder: existingCount + 1,
      },
    });
    res.json(result);
  }),
);

/** GET /api/teachers/:id/assignments?from=&to= — 맞교환 대상 교사의 감독 목록 (확정 월만, 로그인). */
teachersRouter.get(
  '/:id/assignments',
  handle(async (req, res) => {
    const parsed = dateRangeQuerySchema.safeParse(req.query);
    if (!parsed.success) return res.status(400).json({ error: '조회 기간(from, to)을 YYYY-MM-DD 형식으로 입력해주세요.' });
    res.json(await listTeacherAssignments(Number(req.params.id), parsed.data, req.user!, { swappableOnly: true }));
  }),
);

const unavailableSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '날짜는 YYYY-MM-DD 형식이어야 합니다.'),
  reason: z.string().min(1, '사유를 입력해주세요.'),
});

/** GET /api/teachers/:id/unavailable — 감독 불가일 목록 (본인, ADMIN). */
teachersRouter.get(
  '/:id/unavailable',
  requireSelfOrAdmin((req) => Number(req.params.id)),
  handle(async (req, res) => {
    const teacherId = Number(req.params.id);
    const list = await prisma.teacherUnavailableDate.findMany({
      where: { teacherId },
      orderBy: { date: 'asc' },
    });
    res.json(list);
  }),
);

/** POST /api/teachers/:id/unavailable — 감독 불가일 등록 (본인, ADMIN). */
teachersRouter.post(
  '/:id/unavailable',
  requireSelfOrAdmin((req) => Number(req.params.id)),
  handle(async (req, res) => {
    const teacherId = Number(req.params.id);
    const parsed = unavailableSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message ?? '입력값이 올바르지 않습니다.' });
    }
    const created = await prisma.teacherUnavailableDate.upsert({
      where: { teacherId_date: { teacherId, date: parsed.data.date } },
      update: { reason: parsed.data.reason },
      create: { teacherId, date: parsed.data.date, reason: parsed.data.reason },
    });
    res.status(201).json(created);
  }),
);

/** DELETE /api/teachers/:id/unavailable/:recordId — 감독 불가일 삭제 (본인, ADMIN). */
teachersRouter.delete(
  '/:id/unavailable/:recordId',
  requireSelfOrAdmin((req) => Number(req.params.id)),
  handle(async (req, res) => {
    const teacherId = Number(req.params.id);
    const recordId = Number(req.params.recordId);
    const record = await prisma.teacherUnavailableDate.findUnique({ where: { id: recordId } });
    if (!record || record.teacherId !== teacherId) {
      return res.status(404).json({ error: '해당 기록을 찾을 수 없습니다.' });
    }
    await prisma.teacherUnavailableDate.delete({ where: { id: recordId } });
    res.json({ ok: true });
  }),
);

const ymSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, '월은 YYYY-MM 형식이어야 합니다.');
const statsExclusionSchema = z
  .object({ from: ymSchema, to: ymSchema.optional() })
  .transform((v) => ({ from: v.from, to: v.to ?? v.from }))
  .refine((v) => v.from <= v.to, '시작 월이 끝 월보다 늦을 수 없습니다.');

/**
 * POST /api/teachers/:id/stats-exclusions — 통계 제외 월 등록 {from: 'YYYY-MM', to?} (ADMIN, 학년부장).
 * 휴직·파견 등으로 그 달 통계 목록·공정성 지표에서 뺄 교사. 이미 등록된 월은 그대로 둔다.
 */
teachersRouter.post(
  '/:id/stats-exclusions',
  requireScheduleManager,
  handle(async (req, res) => {
    const teacherId = Number(req.params.id);
    const parsed = statsExclusionSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? '월을 올바르게 입력해주세요.' });
    if (!(await prisma.teacher.findUnique({ where: { id: teacherId } }))) {
      return res.status(404).json({ error: '해당 교사를 찾을 수 없습니다.' });
    }
    const months: { year: number; month: number }[] = [];
    let [y, m] = parsed.data.from.split('-').map(Number);
    const [ty, tm] = parsed.data.to.split('-').map(Number);
    while (y < ty || (y === ty && m <= tm)) {
      months.push({ year: y, month: m });
      [y, m] = m === 12 ? [y + 1, 1] : [y, m + 1];
      if (months.length > 36) return res.status(400).json({ error: '한 번에 36개월까지 등록할 수 있습니다.' });
    }
    for (const { year, month } of months) {
      await prisma.teacherStatsExclusion.upsert({
        where: { teacherId_year_month: { teacherId, year, month } },
        update: {},
        create: { teacherId, year, month },
      });
    }
    res.status(201).json({ added: months.length });
  }),
);

/** DELETE /api/teachers/:id/stats-exclusions/:recordId — 통계 제외 월 삭제 (ADMIN, 학년부장). */
teachersRouter.delete(
  '/:id/stats-exclusions/:recordId',
  requireScheduleManager,
  handle(async (req, res) => {
    const record = await prisma.teacherStatsExclusion.findUnique({ where: { id: Number(req.params.recordId) } });
    if (!record || record.teacherId !== Number(req.params.id)) {
      return res.status(404).json({ error: '해당 기록을 찾을 수 없습니다.' });
    }
    await prisma.teacherStatsExclusion.delete({ where: { id: record.id } });
    res.json({ ok: true });
  }),
);

const weekdayExclusionsSchema = z.array(
  z.object({ weekday: weekdaySchema, reason: weekdayExclusionReasonSchema }),
);

/**
 * PUT /api/teachers/:id/weekday-exclusions — 요일 제외(방과후 등) 전체 교체 (본인, ADMIN).
 * body: [{ weekday, reason }, ...] — 현재 목록으로 완전히 대체한다.
 */
teachersRouter.put(
  '/:id/weekday-exclusions',
  requireSelfOrAdmin((req) => Number(req.params.id)),
  handle(async (req, res) => {
    const teacherId = Number(req.params.id);
    const parsed = weekdayExclusionsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: '입력값이 올바르지 않습니다.' });
    }

    await prisma.$transaction([
      prisma.teacherWeekdayExclusion.deleteMany({ where: { teacherId } }),
      prisma.teacherWeekdayExclusion.createMany({
        data: parsed.data.map((e) => ({ teacherId, weekday: e.weekday, reason: e.reason })),
      }),
    ]);

    const list = await prisma.teacherWeekdayExclusion.findMany({ where: { teacherId } });
    res.json(list);
  }),
);

const orderSchema = z.object({
  rotationGroup: z.enum(['WEEKDAY', 'FRIDAY']),
  teacherIds: z.array(z.number().int()).min(1),
});

export const gradeOrderRouter = Router();
gradeOrderRouter.use(requireAuth);

/** GET /api/grades/rotation-status — 학년·그룹별 현재 순환 순서, 마지막 확정 감독, 다음 시작 교사 (로그인). */
gradeOrderRouter.get(
  '/rotation-status',
  handle(async (_req, res) => {
    res.json(await getRotationStatus());
  }),
);

/** PUT /api/grades/:grade/order — 학년×요일그룹별 순환 순서 변경 (ADMIN, 해당 학년부장). */
gradeOrderRouter.put(
  '/:grade/order',
  requireGradeScope((req) => Number(req.params.grade)),
  handle(async (req, res) => {
    const grade = Number(req.params.grade);
    const parsed = orderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: '입력값이 올바르지 않습니다.' });
    }
    const { rotationGroup, teacherIds } = parsed.data;

    const rows = await prisma.teacherGrade.findMany({ where: { grade, teacherId: { in: teacherIds } } });
    if (rows.length !== teacherIds.length) {
      return res
        .status(400)
        .json({ error: '해당 학년에 등록되지 않은 교사가 순서 목록에 포함되어 있습니다.' });
    }

    const field = rotationGroup === 'WEEKDAY' ? 'weekdayOrder' : 'fridayOrder';
    await prisma.$transaction(
      teacherIds.map((teacherId, index) =>
        prisma.teacherGrade.update({
          where: { teacherId_grade: { teacherId, grade } },
          data: { [field]: index + 1 },
        }),
      ),
    );

    const updated = await prisma.teacherGrade.findMany({
      where: { grade },
      orderBy: { [field]: 'asc' },
    });
    res.json(updated);
  }),
);
