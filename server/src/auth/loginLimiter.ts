const WINDOW_CLEANUP_SIZE = 10_000;

interface Entry {
  failures: number;
  resetAt: number;
}

/**
 * IP별 PIN 로그인 실패 횟수. 계정 잠금만으로는 여러 계정을 돌아가며 PIN을 추측하는 공격을 막지 못한다.
 * 컨테이너 1대로 운영하므로 메모리에 둔다 (서버를 재시작하면 초기화된다).
 */
const entries = new Map<string, Entry>();

const positiveInt = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
};

/**
 * 로그인을 시도하기 전에 부른다. 한도를 넘었으면 blocked와 풀리는 시각을 돌려준다.
 * 동시에 많은 요청을 보내 한도를 피하지 못하도록 먼저 1회를 세고, 성공하면 release()로 되돌린다.
 */
export function reserveLoginAttempt(
  ip: string,
  now = Date.now(),
): { blocked: true; resetAt: Date } | { blocked: false; release: () => void } {
  // 학교에서는 여러 교사가 같은 공인 IP를 쓰므로 계정 잠금(5회)보다 넉넉하게 둔다.
  const max = positiveInt(process.env.LOGIN_IP_MAX_FAILURES, 20);
  const windowMs = positiveInt(process.env.LOGIN_IP_WINDOW_MINUTES, 60) * 60 * 1000;

  if (entries.size > WINDOW_CLEANUP_SIZE) {
    for (const [key, e] of entries) if (e.resetAt <= now) entries.delete(key);
  }

  let entry = entries.get(ip);
  if (!entry || entry.resetAt <= now) {
    entry = { failures: 0, resetAt: now + windowMs };
    entries.set(ip, entry);
  }
  if (entry.failures >= max) return { blocked: true, resetAt: new Date(entry.resetAt) };

  const current = entry;
  current.failures += 1;
  return { blocked: false, release: () => void (current.failures -= 1) };
}
