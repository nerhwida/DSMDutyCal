import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import { formatDateTime, todayInSeoul } from '../lib/date';
import type { AccessAction, AccessLogResponse, AccessLogRow } from '../types';

const ACTION_LABEL: Record<AccessAction, string> = {
  LOGIN: '로그인',
  LOGIN_FAILED: '로그인 실패',
  LOGOUT: '로그아웃',
  VIEW_TEACHERS: '교사 목록 조회',
  DOWNLOAD_BACKUP: '백업 내려받기',
};
const ACTIONS = Object.keys(ACTION_LABEL) as AccessAction[];

const REASON_LABEL: Record<string, string> = {
  NOT_FOUND: '등록되지 않은 이름',
  INACTIVE: '비활성 계정',
  LOCKED: '계정 잠김',
  WRONG_PIN: 'PIN 불일치',
  NOT_REGISTERED: '연결되지 않은 Google 계정',
  NOT_SCHOOL_ACCOUNT: '학교 계정 아님',
  GOOGLE_LINKED: 'Google 연결 계정의 PIN 로그인',
  INVALID_TOKEN: 'Google 인증 확인 실패',
};

function describe({ detail }: AccessLogRow): string {
  return [
    detail.method === 'GOOGLE' ? 'Google' : detail.method,
    detail.reason && (REASON_LABEL[detail.reason] ?? detail.reason),
    detail.count !== undefined && `${detail.count}명`,
    detail.fileName,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** 관리자 전용: 로그인·개인정보 조회·백업 내려받기 기록. */
export function AccessLogPage() {
  const [from, setFrom] = useState(todayInSeoul);
  const [to, setTo] = useState(todayInSeoul);
  const [action, setAction] = useState<AccessAction | ''>('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<AccessLogResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!from || !to) return;
    setError(null);
    try {
      const q = `from=${from}&to=${to}&page=${page}${action ? `&action=${action}` : ''}`;
      setData(await api.get<AccessLogResponse>(`/api/access-logs?${q}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : '접속기록을 불러오지 못했습니다.');
    }
  }, [from, to, page, action]);

  useEffect(() => {
    load();
  }, [load]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <div className="max-w-6xl space-y-4">
      <div className="flex flex-wrap items-center gap-4">
        <h2 className="text-base font-semibold text-slate-800">접속기록</h2>
        {data && (
          <span className="text-xs text-slate-500">
            {data.total}건 · {data.keepDays}일 보관 후 자동 삭제
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded border border-slate-200 bg-white px-3 py-2 text-sm">
        <input
          type="date"
          aria-label="시작일"
          value={from}
          onChange={(e) => {
            setFrom(e.target.value);
            setPage(1);
          }}
          className="rounded border border-slate-300 px-2 py-1"
        />
        ~
        <input
          type="date"
          aria-label="종료일"
          value={to}
          onChange={(e) => {
            setTo(e.target.value);
            setPage(1);
          }}
          className="rounded border border-slate-300 px-2 py-1"
        />
        <select
          aria-label="종류"
          value={action}
          onChange={(e) => {
            setAction(e.target.value as AccessAction | '');
            setPage(1);
          }}
          className="rounded border border-slate-300 px-2 py-1"
        >
          <option value="">전체</option>
          {ACTIONS.map((a) => (
            <option key={a} value={a}>
              {ACTION_LABEL[a]}
            </option>
          ))}
        </select>
        <button onClick={load} className="rounded border border-slate-300 px-3 py-1 text-slate-600 hover:bg-slate-100">
          새로고침
        </button>
      </div>

      {error && <p className="text-sm text-red-600">{error}</p>}

      <div className="overflow-x-auto rounded border border-slate-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-slate-600">
            <tr>
              <th className="px-3 py-2 text-left">일시</th>
              <th className="px-3 py-2 text-left">사용자</th>
              <th className="px-3 py-2 text-left">종류</th>
              <th className="px-3 py-2 text-left">내용</th>
              <th className="px-3 py-2 text-left">접속 IP</th>
            </tr>
          </thead>
          <tbody>
            {data?.rows.map((r) => (
              <tr key={r.id} className="border-t border-slate-100">
                <td className="px-3 py-1.5 text-xs text-slate-500">{formatDateTime(r.createdAt)}</td>
                <td className="px-3 py-1.5">{r.teacherName}</td>
                <td className={`px-3 py-1.5 ${r.action === 'LOGIN_FAILED' ? 'text-red-600' : ''}`}>
                  {ACTION_LABEL[r.action]}
                </td>
                <td className="px-3 py-1.5 text-xs text-slate-600">{describe(r)}</td>
                <td className="px-3 py-1.5 text-xs text-slate-600">{r.ip}</td>
              </tr>
            ))}
            {data?.rows.length === 0 && (
              <tr>
                <td colSpan={5} className="px-3 py-4 text-center text-xs text-slate-400">
                  접속기록이 없습니다.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {pages > 1 && (
        <div className="flex items-center gap-3 text-sm text-slate-600">
          <button disabled={page <= 1} onClick={() => setPage(page - 1)} className="disabled:opacity-40">
            ◀ 이전
          </button>
          {page} / {pages}
          <button disabled={page >= pages} onClick={() => setPage(page + 1)} className="disabled:opacity-40">
            다음 ▶
          </button>
        </div>
      )}
    </div>
  );
}
