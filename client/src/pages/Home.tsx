import { useState } from 'react';
import { roleLabel, useAuth } from '../auth/AuthContext';
import { NotificationBell } from '../components/NotificationBell';
import { GoogleLinkDialog } from '../components/GoogleLinkDialog';
import { CalendarPage } from './CalendarPage';
import { MyDutyPage } from './MyDutyPage';
import { StatsPage } from './StatsPage';
import { HistoryPage } from './HistoryPage';
import { TeacherManagementPage } from './TeacherManagementPage';
import { SpecialDaysPage } from './SpecialDaysPage';
import { InitialCountsPage } from './InitialCountsPage';
import { ApiClientsPage } from './ApiClientsPage';
import { SettingsPage } from './SettingsPage';
import { MakeupPage } from './MakeupPage';
import { AccessLogPage } from './AccessLogPage';

type Tab =
  | 'calendar'
  | 'my-duty'
  | 'makeup'
  | 'stats'
  | 'history'
  | 'teachers'
  | 'special-days'
  | 'initial-counts'
  | 'api-clients'
  | 'access-logs'
  | 'settings';

const EMAIL_LATER_KEY = 'dutycal.emailRegisterLater';

/** '나중에 하기'를 누른 로그인 세션(브라우저 탭)에서는 Google 계정 연결 창을 다시 띄우지 않는다. */
function emailLaterDismissed(): boolean {
  try {
    return sessionStorage.getItem(EMAIL_LATER_KEY) === '1';
  } catch {
    return false;
  }
}

export function HomePage() {
  const { user, logout } = useAuth();
  const [emailLater, setEmailLater] = useState(emailLaterDismissed);
  const canManageTeachers = !!user && (user.isAdmin || user.gradeHeadOf.length > 0);
  // F1-3: 일반 교사는 '내 감독'이 기본 진입 화면, 학년부장·ADMIN은 달력.
  const [tab, setTab] = useState<Tab>(canManageTeachers ? 'calendar' : 'my-duty');
  if (!user) return null;

  const tabs: { key: Tab; label: string; visible: boolean }[] = [
    { key: 'calendar', label: '월간 달력', visible: true },
    { key: 'my-duty', label: '내 감독', visible: true },
    { key: 'makeup', label: '방과후 보강', visible: true },
    // 일반 교사에게는 통계·일정 관리 탭을 보여 주지 않는다
    { key: 'stats', label: '통계', visible: canManageTeachers },
    { key: 'history', label: '변경 이력', visible: true },
    { key: 'teachers', label: '교사 관리', visible: canManageTeachers },
    { key: 'special-days', label: '일정 관리', visible: canManageTeachers },
    { key: 'initial-counts', label: '초기 누계', visible: user.isAdmin },
    { key: 'api-clients', label: 'API 연동', visible: user.isAdmin },
    { key: 'access-logs', label: '접속기록', visible: user.isAdmin },
    { key: 'settings', label: '설정', visible: user.isAdmin },
  ];

  function postponeEmail() {
    try {
      sessionStorage.setItem(EMAIL_LATER_KEY, '1');
    } catch {
      // 저장소를 못 쓰면 이번 화면에서만 닫는다
    }
    setEmailLater(true);
  }

  return (
    <div className="min-h-screen bg-slate-50 print:min-h-0 print:bg-white">
      {/* 동의 필수가 꺼져 있을 때만 여기서 선택 등록을 권한다 (켜져 있으면 App이 먼저 막는다). */}
      {user.email === null && !emailLater && <GoogleLinkDialog onClose={postponeEmail} />}
      <header className="flex items-center justify-between border-b border-slate-200 bg-white px-6 py-3 print:hidden">
        <span className="text-sm font-medium text-slate-700">
          {user.name} 선생님 ({roleLabel(user)})
        </span>
        <div className="flex items-center gap-2">
          <NotificationBell />
          <button
            onClick={() => logout()}
            className="rounded border border-slate-300 px-3 py-1.5 text-sm text-slate-600 hover:bg-slate-100"
          >
            로그아웃
          </button>
        </div>
      </header>

      <nav className="flex gap-1 border-b border-slate-200 bg-white px-6 print:hidden">
        {tabs
          .filter((t) => t.visible)
          .map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`border-b-2 px-3 py-2 text-sm ${
                tab === t.key
                  ? 'border-slate-800 font-medium text-slate-900'
                  : 'border-transparent text-slate-500 hover:text-slate-700'
              }`}
            >
              {t.label}
            </button>
          ))}
      </nav>

      <main className="p-6 print:p-0">
        {tab === 'calendar' && <CalendarPage />}
        {tab === 'my-duty' && <MyDutyPage />}
        {tab === 'makeup' && <MakeupPage />}
        {tab === 'stats' && canManageTeachers && <StatsPage />}
        {tab === 'history' && <HistoryPage />}
        {tab === 'teachers' && canManageTeachers && <TeacherManagementPage />}
        {tab === 'special-days' && canManageTeachers && <SpecialDaysPage />}
        {tab === 'initial-counts' && user.isAdmin && <InitialCountsPage />}
        {tab === 'api-clients' && user.isAdmin && <ApiClientsPage />}
        {tab === 'access-logs' && user.isAdmin && <AccessLogPage />}
        {tab === 'settings' && user.isAdmin && <SettingsPage />}
      </main>
    </div>
  );
}
