import { prisma } from '../lib/prisma.js';
import { verifyPin } from './pin.js';

/**
 * 로그인한 상태에서 본인 PIN을 다시 확인한다 (PIN 변경, 전체 PIN 초기화, 백업 복원, 마감 해제).
 * 로그인된 화면을 다른 사람이 쓰더라도 PIN을 계속 대입해 알아내지 못하도록 교사별로 틀린 횟수를 제한한다.
 * 한도와 잠금 시간은 로그인과 같은 설정을 쓰고, 횟수는 메모리에 둔다 (서버를 재시작하면 초기화된다).
 */
export type PinConfirmResult = 'OK' | 'WRONG' | 'BLOCKED';

export const PIN_CONFIRM_BLOCKED_MESSAGE = 'PIN을 여러 번 틀려 확인이 잠겼습니다. 잠시 후 다시 시도해주세요.';

const entries = new Map<number, { failures: number; resetAt: number }>();

export async function confirmOwnPin(teacherId: number, pin: string, now = Date.now()): Promise<PinConfirmResult> {
  const max = Number(process.env.LOGIN_MAX_ATTEMPTS ?? '5');
  const windowMs = Number(process.env.LOGIN_LOCKOUT_MINUTES ?? '5') * 60 * 1000;

  let entry = entries.get(teacherId);
  if (!entry || entry.resetAt <= now) {
    entry = { failures: 0, resetAt: now + windowMs };
    entries.set(teacherId, entry);
  }
  if (entry.failures >= max) return 'BLOCKED';

  // 동시에 많은 요청을 보내 한도를 피하지 못하도록 확인하기 전에 먼저 센다.
  entry.failures += 1;
  const teacher = await prisma.teacher.findUniqueOrThrow({ where: { id: teacherId } });
  if (!(await verifyPin(pin, teacher.pinHash))) return 'WRONG';
  entries.delete(teacherId);
  return 'OK';
}
