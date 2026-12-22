import type { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { ServiceError } from '../services/schedulerService.js';

/**
 * async 라우트 핸들러 래퍼. ServiceError는 해당 상태 코드 + 한국어 메시지(+ details)로,
 * 그 외 예외는 500으로 응답한다. (Express 4는 async 핸들러의 예외를 잡지 못한다.)
 */
export function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response, _next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof ServiceError) {
        return res.status(err.status).json({ error: err.message, ...err.details });
      }
      // eslint-disable-next-line no-console
      console.error(err);
      return res.status(500).json({ error: '요청 처리 중 오류가 발생했습니다.' });
    }
  };
}

/** async 미들웨어 래퍼. 예외를 errorHandler로 넘긴다 (잡지 않으면 서버 프로세스가 종료된다). */
export function asyncMiddleware(fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

const MAX_ID = 2_147_483_647;

/** 주소의 번호(:id, :recordId, :historyId)가 1 이상의 정수가 아니면 라우트 실행 전에 400을 돌려준다. */
export function validateIdParams(router: Router) {
  for (const name of ['id', 'recordId', 'historyId']) {
    router.param(name, (_req, res, next, value: string) => {
      if (!/^[1-9]\d*$/.test(value) || Number(value) > MAX_ID) {
        return res.status(400).json({ error: '번호가 올바르지 않습니다.' });
      }
      next();
    });
  }
}

/** 라우터 밖(미들웨어, 본문 해석 등)에서 난 오류를 일반 안내문으로 응답한다. 모든 라우트 뒤에 등록한다. */
export function errorHandler(err: unknown, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(err);
  const status = (err as { status?: unknown } | null)?.status;
  if (status === 413) return res.status(413).json({ error: '보낸 내용이 너무 큽니다.' });
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return res.status(status).json({ error: '요청 형식이 올바르지 않습니다.' });
  }
  // eslint-disable-next-line no-console
  console.error(err);
  res.status(500).json({ error: '요청 처리 중 오류가 발생했습니다.' });
}
