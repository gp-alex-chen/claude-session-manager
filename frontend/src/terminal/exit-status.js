const WINDOWS_EXIT_REASONS = new Map([
  [0xC0000005, '内存访问冲突'],
  [0xC00000FD, '栈溢出'],
  [0xC0000409, '栈缓冲区异常'],
  [0xC000013A, '控制台中断'],
]);

export function normalizeExitInfo(detail) {
  if (!detail || typeof detail !== 'object') {
    return { killed: false, hasCode: false, code: null, abnormal: false };
  }
  const killed = Boolean(detail.killed);
  const hasCode = Boolean(detail.hasCode) && Number.isFinite(Number(detail.code));
  const code = hasCode ? (Number(detail.code) >>> 0) : null;
  return { killed, hasCode, code, abnormal: !killed && hasCode && code !== 0 };
}

export function formatExitCode(code) {
  const unsigned = Number(code) >>> 0;
  if (unsigned === 0) return '0';
  if (unsigned >= 0x80000000) {
    const hex = '0x' + unsigned.toString(16).toUpperCase().padStart(8, '0');
    const reason = WINDOWS_EXIT_REASONS.get(unsigned);
    return reason ? `${hex}（${reason}）` : hex;
  }
  return String(unsigned);
}

export function formatPaneExitStatus(exitInfo) {
  if (exitInfo?.abnormal) {
    return '异常退出 · ' + formatExitCode(exitInfo.code);
  }
  return '会话已退出';
}

export function formatExitBannerText(exitInfo) {
  if (exitInfo?.abnormal) {
    return '进程异常退出 · 退出码 ' + formatExitCode(exitInfo.code);
  }
  if (exitInfo?.hasCode && exitInfo.code === 0) {
    return '会话已退出（退出码 0）';
  }
  return '会话已退出';
}

export function formatGlobalExitStatus(session) {
  const label = session?.labelText || session?.name || '';
  const info = session?.exitInfo;
  if (info?.abnormal) {
    const detail = '异常退出（退出码 ' + formatExitCode(info.code) + '）';
    return label ? `${label} ${detail}` : detail;
  }
  return label ? '会话已退出: ' + label : '会话已退出';
}
