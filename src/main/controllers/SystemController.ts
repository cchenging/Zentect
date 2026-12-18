// 📁 路径：src/main/controllers/SystemController.ts
import { dialog, BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { IpcRouter } from '../core/IpcRouter';
import { SystemService } from '../services/SystemService';
import { IPC_CHANNELS } from '../../modules/infra/ipc/IpcConstants';
import { AppError, ErrorCode } from '../../modules/infra/error/AppError';
import { ALL_MEDIA_EXTENSIONS } from '../../modules/infra/i18n/dictionary';
import { SettingsRepository } from '../database/repositories/SettingsRepository';

export class SystemController {
  private systemService: SystemService;

  constructor() {
    this.systemService = new SystemService();
  }

  public register() {
    const repo = new SettingsRepository();

    // --- 系统设置获取 ---
    IpcRouter.handle(IPC_CHANNELS.SYSTEM_GET_SETTINGS, async () => {
      return repo.getAllSettings();
    });

    IpcRouter.handle(IPC_CHANNELS.SYSTEM_SAVE_SETTINGS, async (_, payload: Record<string, string>) => {
      const cleanPayload = { ...payload };
      delete cleanPayload['success'];
      delete cleanPayload['data'];
      delete cleanPayload['error'];
      repo.saveSettings(cleanPayload);
      return true;
    });

    // 💥 致命修复 1：接收平铺参数 key, defaultVal
    IpcRouter.handle(IPC_CHANNELS.SYSTEM_SETTING_GET, async (_, key: string, defaultVal?: any) => {
      if (!key) return null;
      return repo.get(key, defaultVal ?? null);
    });

    /** 🔧 启动性能修复：批量获取设置，避免 20+ 次并发 IPC + DPAPI 锁竞争
     *  原理：原 useSettingsManager 用 Promise.all 并发 20+ 次 getSetting，
     *  每次 getSetting 在主进程调用 safeDecrypt → CredentialManager.decrypt →
     *  safeStorage.decryptString（Windows DPAPI 同步阻塞），20+ 并发瞬间挤爆
     *  IPC 通道与 SQLite 句柄，DPAPI 频繁进行系统级密钥句柄申请导致锁竞争。
     *  修复：单次 IPC 调用 getAllSettings 返回所有键值对，前端用 schema 做默认值合并。 */
    IpcRouter.handle('settings:getBatch', async () => {
      return repo.getAllSettings();
    });

    // 💥 致命修复 2：接收平铺参数 key, value
    IpcRouter.handle(IPC_CHANNELS.SYSTEM_SETTING_SET, async (_, key: string, value: any) => {
      if (!key) return false;
      repo.saveSettings({ [key]: value });
      return true;
    });

    // --- 系统路径与弹窗 ---
    IpcRouter.handle(IPC_CHANNELS.SYSTEM_GET_PATHS, async () => {
      return this.systemService.getPaths();
    });

    IpcRouter.handle(IPC_CHANNELS.SYSTEM_OPEN_DIR, async () => {
      const { canceled, filePaths } = await dialog.showOpenDialog({ properties: ['openDirectory'] });
      if (canceled || filePaths.length === 0) return null;
      return filePaths[0];
    });

    IpcRouter.handle(IPC_CHANNELS.SYSTEM_OPEN_MEDIA, async (event) => {
      const win: BrowserWindow | null = BrowserWindow.fromWebContents(event.sender);
      const { canceled, filePaths } = await dialog.showOpenDialog(win as BrowserWindow, {
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'Media Files', extensions: [...ALL_MEDIA_EXTENSIONS] }]
      });
      if (canceled) return [];
      return filePaths;
    });

    // 📁 选择文件夹并扫描其中所有视频（递归，按文件名排序）
    IpcRouter.handle(IPC_CHANNELS.SYSTEM_OPEN_MEDIA_FOLDER, async (event) => {
      const win: BrowserWindow | null = BrowserWindow.fromWebContents(event.sender);
      const { canceled, filePaths } = await dialog.showOpenDialog(win as BrowserWindow, {
        title: '选择视频文件夹',
        properties: ['openDirectory'],
      });
      if (canceled || filePaths.length === 0) return [];
      const exts = new Set(ALL_MEDIA_EXTENSIONS.map((e) => e.replace(/^\./, '').toLowerCase()));
      const found: string[] = [];
      const walk = async (dir: string) => {
        let entries: fs.Dirent[] = [];
        try {
          entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (entry.isFile()) {
            const ext = path.extname(entry.name).replace(/^\./, '').toLowerCase();
            if (exts.has(ext)) found.push(full);
          }
        }
      };
      await walk(filePaths[0]);
      return found;
    });

    // 🎵 通用文件选择：支持自定义 filters/properties，供 BGM 上传等场景复用
    IpcRouter.handle(IPC_CHANNELS.SYSTEM_OPEN_FILE, async (event, options?: {
      filters?: Array<{ name: string; extensions: string[] }>;
      properties?: string[];
    }) => {
      const win: BrowserWindow | null = BrowserWindow.fromWebContents(event.sender);
      const { canceled, filePaths } = await dialog.showOpenDialog(win as BrowserWindow, {
        properties: (options?.properties?.length ? options.properties : ['openFile']) as any,
        filters: options?.filters?.length ? options.filters : undefined,
      });
      if (canceled || filePaths.length === 0) return null;
      return filePaths[0];
    });

    // --- 窗口控制 ---
    IpcRouter.handle(IPC_CHANNELS.SYSTEM_RESIZE, async (_, width: number, height: number) => {
      const win = BrowserWindow.getFocusedWindow();
      if (win && width && height) {
        // 保持窗口最小尺寸限制，不重置为更小的值
        const [currentMinWidth, currentMinHeight] = win.getMinimumSize();
        win.setMinimumSize(Math.max(currentMinWidth, 1280), Math.max(currentMinHeight, 750));
        win.setSize(Math.max(width, 1280), Math.max(height, 750), true);
        win.center();
        return true;
      }
      return false;
    });

    IpcRouter.handle(IPC_CHANNELS.SYSTEM_MINIMIZE, async () => {
      BrowserWindow.getFocusedWindow()?.minimize();
      return true;
    });

    IpcRouter.handle(IPC_CHANNELS.SYSTEM_MAXIMIZE, async () => {
      const win = BrowserWindow.getFocusedWindow();
      if (win?.isMaximized()) win.unmaximize();
      else win?.maximize();
      return true;
    });

    IpcRouter.handle(IPC_CHANNELS.SYSTEM_CLOSE, async () => {
      BrowserWindow.getFocusedWindow()?.close();
      return true;
    });

    // --- 兼容旧通道 ---
    IpcRouter.handle(IPC_CHANNELS.SYSTEM_MIGRATE, async (_, oldPath: string, newPath: string) => {
      try {
        return await this.systemService.migrateProjects(oldPath, newPath);
      } catch (e: any) {
        throw new AppError(ErrorCode.FS_WRITE_ERROR, e.message);
      }
    });

    // V1.0: 在文件管理器中打开路径
    IpcRouter.handle(IPC_CHANNELS.SYSTEM_OPEN_PATH, async (_, filePath: string) => {
      if (!filePath) return false;
      const { shell } = require('electron');
      shell.openPath(filePath);
      return true;
    });
  }
}
