// Only for regenerable preferences. Each attempt must re-read the latest state.
// User-initiated saves (including credentials) still report errors to their callers.
export function saveOptionalPreference(writeIfCurrent: () => void): void {
  const delays = [150, 600];
  const attempt = () => {
    try {
      writeIfCurrent();
    } catch (error) {
      const { code, syscall } = (error ?? {}) as { code?: string; syscall?: string };
      const delay = delays.shift();
      if (delay !== undefined && syscall === 'rename' &&
          ['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) {
        setTimeout(attempt, delay).unref?.();
        return;
      }
      console.warn('未能保存可选的启动配置，保留原文件', code ?? 'unknown');
    }
  };
  attempt();
}
