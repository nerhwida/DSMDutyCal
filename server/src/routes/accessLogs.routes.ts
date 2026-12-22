import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { accessLogKeepDays } from '../lib/accessLog.js';
import { ACCESS_ACTIONS } from '../lib/enums.js';
import { handle } from '../lib/http.js';
import { dateRangeQuerySchema } from '../lib/validation.js';
import { requireAdmin, requireAuth } from '../permissions/middleware.js';

/** 접속기록 조회 (ADMIN 전용). 수정·삭제 API는 두지 않는다. */
export const accessLogsRouter = Router();
accessLogsRouter.use(requireAuth, requireAdmin);

const PAGE_SIZE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

const querySchema = dateRangeQuerySchema.extend({
  action: z.enum(ACCESS_ACTIONS).optional(),
  page: z.coerce.number().int().min(1).default(1),
});

/** 그 날짜의 0시(Asia/Seoul). createdAt은 시각이므로 날짜 문자열이 아닌 Date로 비교한다. */
const seoulMidnight = (date: string) => new Date(`${date}T00:00:00+09:00`);

/** GET /api/access-logs?from=&to=&action=&page= — 최신순 100건씩. */
accessLogsRouter.get(
  '/',
  handle(async (req, res) => {
    const parsed = querySchema.safeParse(req.query);
    const from = parsed.success ? seoulMidnight(parsed.data.from) : null;
    const to = parsed.success ? seoulMidnight(parsed.data.to) : null;
    if (!parsed.success || !from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      return res.status(400).json({ error: '조회 조건이 올바르지 않습니다.' });
    }
    const { action, page } = parsed.data;
    const where = { createdAt: { gte: from, lt: new Date(to.getTime() + DAY_MS) }, action };
    const [total, rows] = await Promise.all([
      prisma.accessLog.count({ where }),
      prisma.accessLog.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
      }),
    ]);
    res.json({
      total,
      pageSize: PAGE_SIZE,
      keepDays: accessLogKeepDays(),
      rows: rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) })),
    });
  }),
);
