import { useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { SCHOOL_EMAIL_DOMAIN } from '../components/GoogleLinkDialog';
import { GOOGLE_LOGIN_URL, googleLoginError } from '../lib/googleAuth';

/** PIN 로그인 화면 주소. 메인 로그인 화면은 Google 계정만 보여 주고, PIN은 필요할 때만 이 주소로 들어온다. */
export const PIN_LOGIN_PATH = '/pin';

function LoginCard({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-100 px-4 py-8">
      <div className="w-full max-w-sm rounded-lg bg-white p-8 shadow-md">
        <h1 className="mb-1 text-xl font-bold text-slate-800">DutyCal 로그인</h1>
        <p className="mb-6 text-sm text-slate-500">자율학습 감독 관리 시스템</p>
        {children}
      </div>
    </div>
  );
}

/** 메인 로그인 화면: 학교 Google 계정 로그인. */
export function LoginPage() {
  return (
    <LoginCard>
      <GoogleLoginButton />
      <p className="mt-6 border-t border-slate-200 pt-4 text-xs text-slate-500">
        Google 계정을 아직 연결하지 않았다면{' '}
        <a href={PIN_LOGIN_PATH} className="text-slate-700 underline">
          ID·PIN으로 로그인
        </a>
        한 뒤 개인정보 수집에 동의하고 Google 계정을 연결해 주세요.
      </p>
    </LoginCard>
  );
}

/**
 * ID·PIN 로그인 화면 (/pin). Google 계정을 아직 연결하지 않은 교사가 처음 들어와 동의·연결할 때 쓴다.
 * 연결한 교사는 서버가 PIN 로그인을 막는다 (비상시 PIN_LOGIN_FOR_LINKED=true).
 */
export function PinLoginPage() {
  return (
    <LoginCard>
      <h2 className="mb-3 text-sm font-semibold text-slate-800">ID · PIN 로그인</h2>
      <PinLoginForm />
      <p className="mt-6 border-t border-slate-200 pt-4 text-xs text-slate-500">
        Google 계정을 연결한 교사는 PIN으로 로그인할 수 없습니다.{' '}
        <a href="/" className="text-slate-700 underline">
          Google 계정으로 로그인
        </a>
      </p>
    </LoginCard>
  );
}

/** 학교 Google 계정으로 로그인. 계정을 연결(개인정보 수집 동의)한 교사만 쓸 수 있다. */
function GoogleLoginButton() {
  return (
    <div>
      <a
        href={GOOGLE_LOGIN_URL}
        className="flex w-full items-center justify-center gap-2 rounded border border-slate-300 bg-white py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
      >
        <span className="font-bold text-blue-600">G</span>
        학교 Google 계정으로 로그인
      </a>
      <p className="mt-2 text-xs text-slate-500">@{SCHOOL_EMAIL_DOMAIN} 계정만 사용할 수 있습니다.</p>
      {googleLoginError && <p className="mt-3 text-sm text-red-600">{googleLoginError}</p>}
    </div>
  );
}

function PinLoginForm() {
  const { login } = useAuth();
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('ID를 입력해주세요.');
      return;
    }
    // 형식(숫자 4~6자리)이 맞지 않으면 서버가 'ID 또는 PASSWD가 올바르지 않습니다.'로 답한다
    if (!pin) {
      setError('PASSWD를 입력해주세요.');
      return;
    }
    setSubmitting(true);
    try {
      await login(name.trim(), pin);
      // 로그인 뒤에는 /pin 주소를 남기지 않는다 (로그아웃하면 메인 로그인 화면으로)
      window.history.replaceState(null, '', '/');
    } catch (err) {
      setError(err instanceof Error ? err.message : '로그인에 실패했습니다.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit}>
      <label className="mb-1 block text-sm font-medium text-slate-700">ID</label>
      <input
        type="text"
        autoComplete="username"
        value={name}
        onChange={(e) => setName(e.target.value)}
        className="mb-4 w-full rounded border border-slate-300 px-3 py-2 text-sm"
      />

      <label className="mb-1 block text-sm font-medium text-slate-700">PASSWD</label>
      <input
        type="password"
        autoComplete="current-password"
        inputMode="numeric"
        maxLength={6}
        value={pin}
        onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
        className="mb-4 w-full rounded border border-slate-300 px-3 py-2 text-sm"
      />

      {error && <p className="mb-4 text-sm text-red-600">{error}</p>}

      <button
        type="submit"
        disabled={submitting}
        className="w-full rounded bg-slate-800 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
      >
        {submitting ? '로그인 중...' : '로그인'}
      </button>
    </form>
  );
}
