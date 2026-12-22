import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { prisma } from '../lib/prisma.js';
import { login } from '../auth/authService.js';
import { reserveLoginAttempt } from '../auth/loginLimiter.js';
import { hashPin, isValidPinFormat } from '../auth/pin.js';
import { confirmOwnPin, PIN_CONFIRM_BLOCKED_MESSAGE } from '../auth/pinConfirm.js';
import { destroyTeacherSessions } from '../auth/prismaSessionStore.js';
import { emailConsentRequired, requireAuth } from '../permissions/middleware.js';
import { handle } from '../lib/http.js';
import { recordAudit } from '../lib/audit.js';
import { recordAccess, recordLoginFailure } from '../lib/accessLog.js';
import {
  FLOW_TTL_MS,
  authorizationUrl,
  googleConfig,
  googleOAuth,
  identityFromIdToken,
  newFlow,
  type GoogleFlow,
} from '../auth/googleAuth.js';

export const authRouter = Router();

/** Google 장애 등 비상시 .env의 PIN_LOGIN_FOR_LINKED=true로 연결한 교사의 PIN 로그인을 다시 허용한다. */
const pinLoginForLinkedAllowed = () => process.env.PIN_LOGIN_FOR_LINKED === 'true';

const loginSchema = z.object({
  name: z.string().trim().min(1),
  pin: z.string().min(4).max(6),
});

/** POST /api/auth/login — 이름 + PIN 로그인. (로그인 화면에 교사 목록을 공개하지 않는다.) */
authRouter.post('/login', handle(async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'ID 또는 PASSWD가 올바르지 않습니다.' });
  }

  const attempt = reserveLoginAttempt(req.ip ?? '');
  if (attempt.blocked) {
    // 막힌 요청까지 접속기록에 남기면 공격자가 기록을 끝없이 늘릴 수 있으므로 남기지 않는다 (한도까지의 실패는 남아 있다).
    res.set('Retry-After', String(Math.ceil((attempt.resetAt.getTime() - Date.now()) / 1000)));
    return res.status(429).json({
      error: '같은 네트워크에서 로그인 실패가 너무 많았습니다. 나중에 다시 시도하거나 학교 Google 계정으로 로그인해주세요.',
    });
  }

  const result = await login(parsed.data.name, parsed.data.pin);
  if (!result.ok) {
    await recordLoginFailure(req, { method: 'PIN', name: parsed.data.name, reason: result.reason });
    if (result.reason === 'LOCKED') {
      return res.status(423).json({
        error: '로그인 실패 횟수를 초과하여 계정이 잠겼습니다. 잠시 후 다시 시도해주세요.',
        lockedUntil: result.lockedUntil,
      });
    }
    if (result.reason === 'INACTIVE') {
      return res.status(403).json({ error: '비활성화된 계정입니다. 관리자에게 문의하세요.' });
    }
    return res.status(401).json({ error: 'ID 또는 PASSWD가 올바르지 않습니다.' });
  }

  // PIN이 맞았으므로 추측 시도로 세지 않는다 (아래에서 Google 로그인을 안내하는 경우 포함).
  attempt.release();

  // Google 계정을 연결한 교사는 PIN으로 로그인할 수 없다 (PIN이 새어도 들어올 수 없게). PIN이 맞았을 때만 알려 준다.
  if (!pinLoginForLinkedAllowed()) {
    const teacher = await prisma.teacher.findUnique({ where: { id: result.teacherId }, select: { email: true } });
    if (teacher?.email) {
      await recordLoginFailure(req, { method: 'PIN', name: parsed.data.name, reason: 'GOOGLE_LINKED' });
      return res.status(403).json({
        error: 'Google 계정이 연결된 계정입니다. 로그인 화면에서 Google 계정으로 로그인해 주세요.',
        requiresGoogle: true,
      });
    }
  }

  req.session.regenerate((err) => {
    if (err) {
      return res.status(500).json({ error: '로그인 처리 중 오류가 발생했습니다.' });
    }
    req.session.teacherId = result.teacherId;
    req.session.loginMethod = 'PIN';
    void recordAccess(req, {
      action: 'LOGIN',
      teacher: { id: result.teacherId, name: parsed.data.name },
      detail: { method: 'PIN' },
    }).then(() => res.json({ ok: true, mustChangePin: result.mustChangePin }));
  });
}));

// ---------------------------------------------------------------------------
// Google 계정(학교 Workspace) 로그인
//   로그인: GET /google/login → Google → GET /google/callback → 등록된 이메일의 교사로 로그인
//   연결:   (PIN 로그인 후 동의) GET /google/link?consent=1 → Google → callback → 이메일·동의 일시 저장
// 결과는 화면으로 되돌려 보내고, 실패하면 ?loginError= / ?linkError= 코드를 붙인다 (메시지는 화면이 정한다).
// ---------------------------------------------------------------------------

type GoogleError =
  | 'NOT_CONFIGURED'
  | 'NO_CONSENT'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'FAILED'
  | 'NOT_SCHOOL_ACCOUNT'
  | 'NOT_REGISTERED'
  | 'INACTIVE'
  | 'EMAIL_TAKEN';

function redirectWithError(res: Response, mode: GoogleFlow['mode'], code: GoogleError) {
  res.redirect(`/?${mode === 'LOGIN' ? 'loginError' : 'linkError'}=${code}`);
}

function startGoogle(req: Request, res: Response, mode: GoogleFlow['mode']) {
  const config = googleConfig();
  if (!config) return redirectWithError(res, mode, 'NOT_CONFIGURED');
  const flow = newFlow(mode, mode === 'LINK' ? req.user!.id : undefined);
  req.session.googleFlow = flow;
  req.session.save((err) => {
    if (err) return redirectWithError(res, mode, 'FAILED');
    res.redirect(authorizationUrl(config, flow));
  });
}

/** GET /api/auth/google/login — Google 로그인 시작. */
authRouter.get('/google/login', (req, res) => startGoogle(req, res, 'LOGIN'));

/** GET /api/auth/google/link?consent=1 — 개인정보 수집·이용 동의 후 내 계정에 Google 계정(학교 이메일) 연결. */
authRouter.get('/google/link', requireAuth, (req, res) => {
  if (req.query.consent !== '1') return redirectWithError(res, 'LINK', 'NO_CONSENT');
  startGoogle(req, res, 'LINK');
});

/** GET /api/auth/google/callback — Google이 돌려보내는 주소 (GCP에 등록한 리디렉션 URI). */
authRouter.get(
  '/google/callback',
  handle(async (req, res) => {
    const flow = req.session.googleFlow;
    delete req.session.googleFlow;
    const mode = flow?.mode ?? 'LOGIN';
    if (typeof req.query.error === 'string') return redirectWithError(res, mode, 'CANCELLED');
    if (!flow || req.query.state !== flow.state || Date.now() - flow.startedAt > FLOW_TTL_MS) {
      return redirectWithError(res, mode, 'EXPIRED');
    }
    const config = googleConfig();
    if (!config) return redirectWithError(res, mode, 'NOT_CONFIGURED');
    if (typeof req.query.code !== 'string') return redirectWithError(res, mode, 'FAILED');

    let idToken: string;
    try {
      idToken = await googleOAuth.exchangeCode(config, req.query.code, flow.verifier);
    } catch (err) {
      console.error(err);
      return redirectWithError(res, mode, 'FAILED');
    }
    const identity = identityFromIdToken(idToken, { clientId: config.clientId, nonce: flow.nonce });
    if (identity === 'INVALID_TOKEN' || identity === 'NOT_SCHOOL_ACCOUNT') {
      if (mode === 'LOGIN') await recordLoginFailure(req, { method: 'GOOGLE', reason: identity });
      return redirectWithError(res, mode, identity === 'INVALID_TOKEN' ? 'FAILED' : identity);
    }
    const owner = await prisma.teacher.findUnique({ where: { email: identity.email } });

    if (flow.mode === 'LINK') {
      // 연결을 시작한 교사로 아직 로그인되어 있어야 한다
      if (!req.session.teacherId || req.session.teacherId !== flow.teacherId) return redirectWithError(res, mode, 'EXPIRED');
      if (owner && owner.id !== flow.teacherId) return redirectWithError(res, mode, 'EMAIL_TAKEN');
      const consentAt = new Date();
      await prisma.teacher.update({ where: { id: flow.teacherId }, data: { email: identity.email, emailConsentAt: consentAt } });
      await recordAudit(flow.teacherId, 'REGISTER_EMAIL', { email: identity.email, consentAt, method: 'GOOGLE' });
      return res.redirect('/');
    }

    if (!owner || !owner.active) {
      const reason = owner ? 'INACTIVE' : 'NOT_REGISTERED';
      await recordLoginFailure(req, { method: 'GOOGLE', teacher: owner ?? undefined, reason });
      return redirectWithError(res, mode, reason);
    }
    await prisma.teacher.update({ where: { id: owner.id }, data: { failedLoginCount: 0, lockedUntil: null } });
    await new Promise<void>((resolve, reject) => req.session.regenerate((err) => (err ? reject(err) : resolve())));
    req.session.teacherId = owner.id;
    req.session.loginMethod = 'GOOGLE';
    await recordAccess(req, { action: 'LOGIN', teacher: owner, detail: { method: 'GOOGLE' } });
    res.redirect('/');
  }),
);

/** POST /api/auth/logout */
authRouter.post(
  '/logout',
  handle(async (req, res) => {
    const { teacherId } = req.session;
    const teacher = teacherId ? await prisma.teacher.findUnique({ where: { id: teacherId } }) : null;
    if (teacher) await recordAccess(req, { action: 'LOGOUT', teacher });
    req.session.destroy(() => {
      res.clearCookie('dutycal.sid');
      res.json({ ok: true });
    });
  }),
);

/** GET /api/auth/me — 세션·역할·담당 학년. */
authRouter.get('/me', requireAuth, (req, res) => {
  // emailConsentRequired: 이메일 미등록이면 화면이 동의·등록 화면만 보여 준다.
  res.json({ ...req.user, emailConsentRequired: emailConsentRequired() });
});

const pinChangeSchema = z.object({
  currentPin: z.string().min(4).max(6),
  newPin: z.string().min(4).max(6),
});

/** PUT /api/auth/pin — 본인 PIN 변경. */
authRouter.put('/pin', requireAuth, handle(async (req, res) => {
  const parsed = pinChangeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: '현재 PIN과 새 PIN을 올바르게 입력해주세요.' });
  }
  if (!isValidPinFormat(parsed.data.newPin)) {
    return res.status(400).json({ error: '새 PIN은 숫자 4~6자리로 입력해주세요.' });
  }

  const confirmed = await confirmOwnPin(req.user!.id, parsed.data.currentPin);
  if (confirmed === 'BLOCKED') return res.status(429).json({ error: PIN_CONFIRM_BLOCKED_MESSAGE });
  if (confirmed === 'WRONG') {
    return res.status(401).json({ error: '현재 PIN이 올바르지 않습니다.' });
  }
  // 초기화 PIN(예: 0000)을 그대로 쓰지 못하게 한다
  if (parsed.data.newPin === parsed.data.currentPin) {
    return res.status(400).json({ error: '새 PIN은 현재 PIN과 달라야 합니다.' });
  }

  const pinHash = await hashPin(parsed.data.newPin);
  await prisma.teacher.update({
    where: { id: req.user!.id },
    data: { pinHash, mustChangePin: false },
  });
  // 이전 PIN으로 로그인한 다른 기기는 로그아웃시킨다.
  await destroyTeacherSessions([req.user!.id], { pinOnly: true, exceptSid: req.sessionID });

  res.json({ ok: true });
}));
