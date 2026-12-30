import axios from 'axios';
import { ipcMain } from 'electron';

import { isTrustedMainFrame } from './ipcTrust';

/**
 * 初始化其他杂项 API（如搜索建议等）
 */
export function initializeOtherApi() {
  // 搜索建议
  ipcMain.handle('get-search-suggestions', async (event, keyword: string) => {
    if (!isTrustedMainFrame(event)) return [];
    if (typeof keyword !== 'string' || !keyword.trim()) {
      return [];
    }
    try {
      const response = await axios.get('https://msearchcdn.kugou.com/new/app/i/search.php', {
        params: {
          cmd: 302,
          keyword: keyword.slice(0, 128)
        },
        timeout: 5000,
        maxRedirects: 0
      });
      return response.data;
    } catch (error: any) {
      console.error('[Main Process Proxy] Failed to fetch search suggestions:', error.message);
      return [];
    }
  });
}
