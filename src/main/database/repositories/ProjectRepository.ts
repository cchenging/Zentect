// 📁 路径: src/main/database/repositories/ProjectRepository.ts
import { SQLiteConnection } from '../core/SQLiteConnection';
import { PROJECT_SQL } from '../queries/ProjectQueries';
import { AppLogger } from '../../core/AppLogger';

export class ProjectRepository {
  private get db() { return SQLiteConnection.getInstance().getDB(); }

  /**
   * 💥 统一插入入口：所有通过 insert 进来的项目，都有统一的 create_time 和 update_time 强校验
   * 避免上层 Service 乱传导致时间戳格式不统一
   * @param project 项目数据对象
   * @returns 写入后的安全项目记录
   */
  public insert(project: any) {
    const now = Date.now(); // 💥 统一在此处生成标准 13 位毫秒时间戳
    
    // 补齐缺省字段，确保不出 NOT NULL 错误，并统一时间基准
    const safeProject = {
      ...project,
      create_time: project.create_time || now,
      update_time: project.update_time || now,
      status: project.status || 'active',
      type: project.type || 'workflow'
    };

    const stmt = this.db.prepare(`
      INSERT INTO projects (id, name, path, type, status, create_time, update_time)
      VALUES (@id, @name, @path, @type, @status, @create_time, @update_time)
    `);
    
    stmt.run({
      id: safeProject.id,
      name: safeProject.name,
      path: safeProject.path || '',
      type: safeProject.type,
      status: safeProject.status,
      create_time: safeProject.create_time,
      update_time: safeProject.update_time
    });

    return safeProject;
  }

  public findAll() {
    return this.db.prepare(PROJECT_SQL.FIND_ALL).all();
  }

  public findById(id: string): any {
    return this.findQuickProjectById(id);
  }

  /**
   * 获取项目全部媒体资产（含 file_path），用于级联清理 .trim_cache 等派生产物
   */
  public getAllMediaAssets(projectId: string): Array<{ id: string; file_path: string }> {
    return this.db.prepare(PROJECT_SQL.GET_ALL_MEDIA).all({ projectId }) as Array<{ id: string; file_path: string }>;
  }

  public create(id: string, name: string) {
    this.db.prepare(PROJECT_SQL.CREATE).run({ id, name });
  }

  public delete(id: string) {
    const transaction = this.db.transaction(() => {
      this.db.prepare(PROJECT_SQL.SOFT_DELETE_PROJECT).run({ projectId: id });
      this.db.prepare(PROJECT_SQL.SOFT_DELETE_MEDIA).run({ projectId: id });
      this.db.prepare(PROJECT_SQL.SOFT_DELETE_ROLES).run({ projectId: id });
      this.db.prepare(PROJECT_SQL.SOFT_DELETE_SHOTS).run({ projectId: id });
    });
    transaction();
  }

  /**
   * 读取项目物理目录（projects.path）。
   * 删除流程专用：**不经过 PathManager.getProjectDir** —— 后者在目录缺失时会 mkdir 重建，
   * 会把刚删掉的目录又造回来（删除链路历史隐患）。
   */
  public getProjectPath(id: string): string | null {
    const row = this.db.prepare('SELECT path FROM projects WHERE id = ?').get(id) as { path?: string } | undefined;
    return row?.path || null;
  }

  /**
   * 🧨 彻底清除项目数据（2026-10-16 删除功能修复）：
   *  动态发现**所有含 project_id 列的表**并硬删除该项目的行 —— 新增业务表自动被覆盖，杜绝遗漏残留
   *  （旧实现只软删 projects/media_assets/roles/shots 四表，pipeline_checkpoints、step_results、
   *   project_assets、editor_drafts、chat_history 等全部 project_id 维度数据被遗留 = 「数据没删掉」）。
   *  - projects 主表不在此处删除：由 delete() 软删，维持「列表 is_deleted=0 过滤」契约。
   *  - 单表失败不阻断其余表（失败表名回传调用方记日志）。
   */
  public purgeProjectScopedData(id: string): { tables: string[]; rows: number; failed: string[] } {
    const tables: string[] = [];
    const failed: string[] = [];
    let rows = 0;
    const all = this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as Array<{ name: string }>;
    for (const { name } of all) {
      if (name === 'projects' || name.startsWith('sqlite_')) continue;
      let cols: Array<{ name: string }>;
      try {
        cols = this.db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string }>;
      } catch {
        continue;
      }
      if (!cols.some((c) => c.name === 'project_id')) continue;
      try {
        const res = this.db.prepare(`DELETE FROM "${name}" WHERE project_id = ?`).run(id);
        if (res.changes > 0) {
          tables.push(name);
          rows += res.changes;
        }
      } catch {
        failed.push(name);
      }
    }
    return { tables, rows, failed };
  }

  public updateName(id: string, name: string) {
    this.db.prepare(PROJECT_SQL.UPDATE_NAME).run({ id, name });
  }

  public updatePath(id: string, dir: string) {
    this.db.prepare(PROJECT_SQL.UPDATE_PATH).run({ id, path: dir });
  }

  public updateNameAndPath(id: string, name: string, dir: string) {
    this.db.prepare(PROJECT_SQL.UPDATE_NAME_AND_PATH).run({ id, name, path: dir });
  }

  /** 回写项目目录磁盘占用大小（字节） */
  public updateDiskSize(id: string, size: number) {
    this.db.prepare(`
      UPDATE projects SET disk_size = @size, update_time = datetime('now', 'localtime') WHERE id = @id
    `).run({ id, size });
  }

  /** 回写项目总时长（秒数，TEXT 类型） */
  public updateDuration(id: string, duration: string) {
    this.db.prepare(`
      UPDATE projects SET duration = @duration, update_time = datetime('now', 'localtime') WHERE id = @id
    `).run({ id, duration });
  }

  /** 汇总项目关联素材的总时长（秒数，从 media_assets 聚合） */
  public getMediaTotalDuration(projectId: string): number | null {
    const row = this.db.prepare(
      `SELECT SUM(duration) as total FROM media_assets WHERE project_id = ? AND is_deleted = 0`
    ).get(projectId) as { total: number | null };
    return row?.total ?? null;
  }

  public duplicate(oldId: string, newId: string, newName: string, suffix: string, oldProject: any, newPath: string) {
    const transaction = this.db.transaction(() => {
      this.db.prepare(PROJECT_SQL.COPY_PROJECT).run({
        newId, newName, path: newPath, coverPath: oldProject.coverPath || null, duration: oldProject.duration || '0'
      });

      const medias = this.db.prepare(PROJECT_SQL.GET_ALL_MEDIA).all({ projectId: oldId }) as any[];
      const insertMedia = this.db.prepare(PROJECT_SQL.INSERT_MEDIA_FULL);
      for (const m of medias) {
        insertMedia.run({
          id: m.id + suffix, projectId: newId, episodeNum: m.episode_num || 1, type: m.type, name: m.name,
          filePath: m.file_path ? m.file_path.replace(oldId, newId) : null,
          coverPath: m.cover_path ? m.cover_path.replace(oldId, newId) : null,
          duration: m.duration, status: m.status, width: m.width, height: m.height, fps: m.fps,
          frames: m.frames ? m.frames.replace(new RegExp(oldId, 'g'), newId) : null,
          extractedAudio: m.extracted_audio ? m.extracted_audio.replace(oldId, newId) : null,
          extractedVocals: m.extracted_vocals ? m.extracted_vocals.replace(oldId, newId) : null,
          extractedBgm: m.extracted_bgm ? m.extracted_bgm.replace(oldId, newId) : null,
          extractedText: m.extracted_text || null, extractDuration: m.extract_duration || null, narrationScript: m.narration_script || null
        });
      }

      const roles = this.db.prepare(PROJECT_SQL.GET_ALL_ROLES).all({ projectId: oldId }) as any[];
      const insertRole = this.db.prepare(PROJECT_SQL.INSERT_ROLE_FULL);
      for (const r of roles) {
        insertRole.run({
          id: r.id + suffix, projectId: newId, systemId: r.system_id || null, name: r.name, pronoun: r.pronoun,
          avatar: r.avatar ? r.avatar.replace(oldId, newId) : null, description: r.description, voiceId: r.voice_id,
          mergedRoles: r.merged_roles ? r.merged_roles.replace(new RegExp(oldId, 'g'), newId) : null,
          // 🔧 补全 facesJson：复制工程时原样搬运（避免 INSERT_ROLE_FULL 缺参报错）
          facesJson: r.faces_json || JSON.stringify({ representative: null, faces: [], faceCount: 0 }),
          // 🎭 P1 全局人物注册中心：复制工程时保持 global_character_id 关联（同一人物跨项目复用）
          globalCharacterId: r.global_character_id || null,
          // 🎭 P1.5 角色主次分级：复制工程时原样搬运 tier 标注
          tier: r.tier || '',
        });
      }

      const shots = this.db.prepare(PROJECT_SQL.GET_ALL_SHOTS).all({ projectId: oldId }) as any[];
      const insertShot = this.db.prepare(PROJECT_SQL.INSERT_SHOT_FULL);
      for (const s of shots) {
        insertShot.run({
          id: s.id + suffix, projectId: newId, episodeNum: s.episode_num || 1, timeCode: s.time_code, duration: s.duration,
          aiText: s.ai_text || '', originalText: s.original_text || '',
          roleId: s.role_id ? s.role_id + suffix : null, originalRoleId: s.original_role_id ? s.original_role_id + suffix : null,
          coverPath: s.cover_path ? s.cover_path.replace(oldId, newId) : null, reasoning: s.reasoning || '',
          characters: s.characters ? s.characters.replace(new RegExp(oldId, 'g'), newId) : null, camera: s.camera || '',
          audioPath: s.audio_path ? s.audio_path.replace(oldId, newId) : null, audioDuration: s.audio_duration || 0,
          alignStrategy: s.align_strategy || 'slow', startTime: s.start_time || 0, endTime: s.end_time || 0,
          audioEmotion: s.audio_emotion || '', visionText: s.vision_text || '',
          contextFrames: s.context_frames ? s.context_frames.replace(new RegExp(oldId, 'g'), newId) : null
        });
      }
    });
    transaction();
  }

  /**
   * 加载项目完整数据（含 metadata 中散落的管线运行时字段如 vlmFrames/scriptParagraphs 等）
   * 返回类型带索引签名，允许访问 metadata 展开后的任意字段
   */
  public loadFullProjectData(projectId: string): {
    projectId: string;
    projectName: any;
    canvasData: any;
    mediaItems: any;
    roles: any;
    shots: any;
    aiShots: any;
    [key: string]: any;
  } | null {
    const project = this.findById(projectId);
    if (!project) return null;

    // 从 metadata 中恢复数据
    let metadata: any = {};
    if (project.metadata) {
      try {
        metadata = typeof project.metadata === 'string' ? JSON.parse(project.metadata) : project.metadata;
      } catch (e) {
        console.error('[Repo] 解析 metadata 失败:', e);
      }
    }

    // 💥 关键修复：canvas_data 中保存的管线运行时状态（frameCount/audioSeparated/subStepStatuses 等）
    // 优先于 metadata 中的旧值。SyncDaemon 每 5 秒将最新状态写入 canvas_data，
    // 而 metadata 仅在管线步骤完成时通过 saveFullProjectData 更新。
    // 若管线中断，metadata 中可能残留旧值或 running 状态，canvas_data 中的值更准确。
    let canvasObj: any = {};
    if (project.canvasData) {
      try {
        canvasObj = typeof project.canvasData === 'string' ? JSON.parse(project.canvasData) : project.canvasData;
      } catch (e) {
        console.error('[Repo] 解析 canvas_data 失败:', e);
      }
    }
    // canvas_data 中的值覆盖 metadata（排除画布结构专用字段、独立表已有字段、以及**管线状态字段**）
    // 💥 关键修复：状态字段（subStepStatuses/stepStatuses/stepCompleted 等）必须以 metadata 为准！
    //   根因：canvas_data 由 SyncDaemon 每5秒写入，包含瞬态 running 状态；
    //         metadata 仅在管线步骤完成时通过 saveFullProjectData 更新，代表持久化的确认状态。
    //         若用户关闭应用时管线正在执行，canvas_data 中 running 会覆盖 metadata 中 completed，
    //         前端 hydrate 把 running→idle → 已完成的子步骤状态全部丢失！
    // 💥 关键修复：数据字段（asrLines/shots/mediaItems 等）也必须以 metadata 为准！
    //   根因：canvas_data 中的 asrLines 是 beforeunload 时的瞬态快照，
    //         重试 ASR 后 metadata 已更新为新数据，但 canvas_data 仍是旧数据。
    //         若 canvas_data 覆盖 metadata，重启后会恢复旧的 ASR 结果。
    const CANVAS_SKIP_KEYS = new Set([
      'nodes', 'edges', 'mediaItems', 'viewport', 'shots', 'aiShots', 'roles',
      // 🔧 状态字段：以 metadata（步骤完成时持久化）为准，不让 canvas_data（瞬态快照）覆盖
      'subStepStatuses', 'subStepProgresses', 'stepStatuses', 'stepCompleted',
      'currentStep', 'pipelineRunning', 'pipelineError', 'pipelineProgress',
      'audioConfig', 'extractedVocals', 'extractedBgm', 'extractedAudio',
      'audioSeparationMode', 'asrEngine', 'vocalsIsFallback',
      // 🔧 数据字段：以 metadata（管线结果持久化）为准，避免 canvas_data 旧快照覆盖新结果
      'asrLines', 'frameCount', 'framePaths', 'audioSeparated',
      'extractionConfig', 'vlmFrames', 'scriptParagraphs', 'scriptStyle',
      'speechRate', 'pipelineParams', 'stylePack', 'ttsResults', 'ttsEngine', 'ttsVoiceId',
      'ttsSpeechRate', 'ttsPauseMs', 'ttsPauseManual', 'ttsVoiceManual',
      'ttsEmotionProsody', 'ttsEmotionStrength', 'ttsLoudnessNorm',
      'videoChunks', 'storyboardMode',
      // 🔧 步骤5 匹配数据：以 metadata（步骤5 完成时持久化）为准，不让 canvas_data 瞬态快照覆盖
      'matchResults', 'activeBgm', 'beatTimestamps', 'deepRecommendation',
      // 🔧 产物版本元数据：以 metadata 为准，canvas_data 不携带该字段
      'artifactStamps',
    ]);
    for (const [key, val] of Object.entries(canvasObj)) {
      if (CANVAS_SKIP_KEYS.has(key)) continue;
      if (val !== undefined && val !== null) {
        (metadata as any)[key] = val;
      }
    }

    const rawMediaRows = this.db.prepare(PROJECT_SQL.GET_ALL_MEDIA).all({ projectId });
    // 🔧 只记条数，不整行 dump 媒体行（rawMediaRows[0] 含 frames/embedding 高维数组，刷屏无诊断价值）
    AppLogger.debug('Repo', `[DEBUG][Repo] projectId=${projectId}, rawMediaRows count=${rawMediaRows.length}`);

    let mediaItems = rawMediaRows.map((m: any) => ({
      id: m.id, name: m.name, type: m.type, filePath: m.file_path, coverPath: m.cover_path,
      duration: m.duration, width: m.width, height: m.height, fps: m.fps, status: m.status || 'parsed',
      frames: m.frames ? JSON.parse(m.frames) : undefined, extractedAudio: m.extracted_audio || undefined,
      extractedVocals: m.extracted_vocals || undefined, extractedBgm: m.extracted_bgm || undefined,
      extractedText: m.extracted_text || undefined, extractDuration: m.extract_duration ? parseFloat(m.extract_duration) : undefined,
      narrationScript: m.narration_script ? JSON.parse(m.narration_script) : undefined,
      // 🎬 帧真实时间戳（源坐标，与 frames 顺序对齐）：step2 优先读取真实时间轴，避免 estimatedInterval 估算错位
      framesTimeMs: m.frames_time_ms ? JSON.parse(m.frames_time_ms) : undefined
    }));
    AppLogger.debug('Repo', `[DEBUG][Repo] mapped mediaItems count=${mediaItems.length}`);

    // 💥 关键修复：DB 中的数据（管线最新结果）优先于 metadata 中的旧数据
    // metadata 中的 mediaItems 可能包含过时的 frames（如旧策略的 211 帧），
    // 而 DB 中已被管线更新为新值（如 13 帧），应始终以 DB 为准
    if (metadata.mediaItems && Array.isArray(metadata.mediaItems) && metadata.mediaItems.length > 0) {
      const rawMediaMap = new Map(mediaItems.map((m: any) => [m.id, m]));
      mediaItems = metadata.mediaItems.map((m: any) => {
        const raw = rawMediaMap.get(m.id);
        if (raw) {
          // 🔧 修复：DB 数据优先，但过滤掉 null/undefined 字段，避免覆盖 metadata 的好值
          // 旧版 bug：{ ...m, ...raw } 会让 raw.name=null 覆盖 m.name=文件名 → "未命名"
          // 新版：对 raw 的 null/undefined 字段不覆盖，只让真实值生效
          const filteredRaw: Record<string, any> = {};
          for (const [k, v] of Object.entries(raw)) {
            if (v !== null && v !== undefined) {
              filteredRaw[k] = v;
            }
          }
          return { ...m, ...filteredRaw };
        }
        return { ...m, name: m.name || m.fileName || (m.filePath ? m.filePath.split(/[\\/]/).pop() : '未命名') };
      });
    }

    const roles = this.db.prepare(PROJECT_SQL.GET_ALL_ROLES).all({ projectId }).map((r: any) => {
      /** 💥 从 faces_json 恢复详细信息（性别/年龄/多张人脸缩略图） */
      let facesData: any = null;
      if (r.faces_json) {
        try { facesData = JSON.parse(r.faces_json); } catch {}
      }
      const restoredFaces = facesData?.faces || [];
      const rep = facesData?.representative || null;
      return {
        id: r.id, systemId: r.systemId, name: r.name, pronoun: r.pronoun, description: r.description,
        /** 💥 修复黑头像：补全 avatar 和 avatarPath 字段
         * DB 中 avatar 是相对路径，ProjectService.hydratePaths 会将其转为 magic:// URL
         * 前端 View.tsx 读取 role.avatarPath 显示头像 */
        avatar: r.avatar,
        avatarPath: r.avatar,
        /** 详细信息：representative（含 gender/age）和 faces（多张人脸路径） */
        representative: rep,
        faces: restoredFaces,
        faceCount: facesData?.faceCount ?? restoredFaces.length,
        voiceId: r.voice_id, mergedRoles: r.merged_roles ? JSON.parse(r.merged_roles) : [],
        /** 🎭 P1 全局人物注册中心：读回 global_character_id（可空） */
        globalCharacterId: r.global_character_id || undefined,
        /** 🎭 P1.5 角色主次分级：读回 tier 标注（main/supporting/extra），供前端分组展示 */
        tier: r.tier || undefined,
      };
    });

    const allShots = this.db.prepare(PROJECT_SQL.GET_ALL_SHOTS).all({ projectId }).map((s: any) => ({
      id: s.id, time: s.time_code, duration: s.duration, start: s.start_time || 0, end: s.end_time || 0,
      originalText: s.original_text || '', aiText: s.ai_text || '', roleId: s.role_id || null, originalRoleId: s.original_role_id || null,
      coverPath: s.cover_path || '', reasoning: s.reasoning || '', characters: s.characters ? JSON.parse(s.characters) : [],
      camera: s.camera || '', audioPath: s.audio_path || '', audioDuration: s.audio_duration || 0, alignStrategy: s.align_strategy || 'slow',
      audioEmotion: s.audio_emotion || '', visionText: s.vision_text || '', contextFrames: s.context_frames ? JSON.parse(s.context_frames) : []
    }));

    return {
      projectId,
      projectName: project.name,
      canvasData: project.canvasData,
      mediaItems,
      roles,
      shots: allShots.filter((s: any) => s.id && !s.id.startsWith('ai_shot_')),
      aiShots: allShots.filter((s: any) => s.id && s.id.startsWith('ai_shot_')),
      // 把 metadata 中的其他字段也返回，方便 hydrate
      // 💥 关键修复：排除 mediaItems（已在上面精确合并），防止 ...metadata 覆盖带 frames 的数据
      ...Object.fromEntries(Object.entries(metadata).filter(([key]) => key !== 'mediaItems'))
    };
  }

  public saveFullProjectData(projectId: string, data: any) {
    const transaction = this.db.transaction(() => {
      /** 💥 关键修复：合并现有 metadata 而非覆盖，防止不同调用方写入的字段互相覆盖 */
      const project = this.findById(projectId);
      let existingMetadata: any = {};
      if (project?.metadata) {
        try {
          existingMetadata = typeof project.metadata === 'string'
            ? JSON.parse(project.metadata) : project.metadata;
        } catch {}
      }

      const metadata: any = { ...existingMetadata };
      // 🔧 修复状态丢失：空数组不覆盖已有 asrLines
      // 旧版 bug：ASR 失败时 asrLines=[] 仍是 truthy → 覆盖数据库中已有的成功 asrLines
      //          → 重新进项目 asrLines 全没了
      // 修复：只有非空数组才覆盖，空数组保留数据库原值（保留之前成功状态）
      if (Array.isArray(data.asrLines) && data.asrLines.length > 0) {
        metadata.asrLines = data.asrLines;
      } else if (data.clearAsrLines === true) {
        // 用户显式删光全部台词：允许真正清空（区别于 ASR 失败时的空数组保护）
        metadata.asrLines = [];
      }
      // 🔧 修复状态丢失：frameCount=0 不覆盖已有非零值
      // 旧版 bug：ASR 失败时 frameCount=0 覆盖之前成功的帧数
      if (typeof data.frameCount === 'number' && data.frameCount > 0) {
        metadata.frameCount = data.frameCount;
      }
      /** 🚫 时间线排除区间（广告/无关片段）：允许空数组（用户删光标记也要真正落库） */
      if (Array.isArray(data.excludedRanges)) {
        metadata.excludedRanges = data.excludedRanges;
      }
      /** 💥 持久化帧路径数组，确保重进项目帧数据不丢失 */
      if (data.framePaths && Array.isArray(data.framePaths) && data.framePaths.length > 0) {
        metadata.framePaths = data.framePaths;
      }
      // 🔧 修复状态丢失：audioSeparated=false 不覆盖已有 true
      // 旧版 bug：ASR 失败时 audioSeparated=false 覆盖之前成功的 true
      //          → 重进项目音频分离状态丢失
      // 修复：只有 true 才覆盖（分离成功），false 保留数据库原值
      if (data.audioSeparated === true) {
        metadata.audioSeparated = true;
      }
      // 🔧 修复状态丢失：subStepStatuses 空对象不覆盖
      // 旧版 bug：ASR 失败时 subStepStatuses={whisper:'failed'} 覆盖之前成功的 'completed'
      // 修复：只有对象非空且包含至少一个 key 才覆盖
      if (data.subStepStatuses && typeof data.subStepStatuses === 'object'
          && Object.keys(data.subStepStatuses).length > 0) {
        // 🔧 合并而非覆盖：保留已有的 completed 状态，只更新新状态
        // 避免部分失败的状态覆盖整体成功的状态
        const existing = metadata.subStepStatuses || {};
        metadata.subStepStatuses = { ...existing, ...data.subStepStatuses };
      }
      if (data.subStepProgresses && typeof data.subStepProgresses === 'object'
          && Object.keys(data.subStepProgresses).length > 0) {
        metadata.subStepProgresses = data.subStepProgresses;
      }
      // 持久化子步骤耗时记录，确保重进项目后仍可查看上次执行耗时
      if (data.subStepTimings && typeof data.subStepTimings === 'object'
          && Object.keys(data.subStepTimings).length > 0) {
        metadata.subStepTimings = data.subStepTimings;
      }
      // 🔧 修复状态丢失：stepStatuses 空数组不覆盖
      if (Array.isArray(data.stepStatuses) && data.stepStatuses.length > 0) {
        metadata.stepStatuses = data.stepStatuses;
      }
      // 🔧 修复状态丢失：stepCompleted 空数组不覆盖
      if (Array.isArray(data.stepCompleted) && data.stepCompleted.length > 0) {
        metadata.stepCompleted = data.stepCompleted;
      }
      /** 💥 持久化当前步骤，确保重进后能继续下一步 */
      if (data.currentStep) metadata.currentStep = data.currentStep;
      if (data.storyboardMode) metadata.storyboardMode = data.storyboardMode;
      /** 💥 持久化抽帧配置，确保重进项目后参数不丢失 */
      if (data.extractionConfig) metadata.extractionConfig = data.extractionConfig;
      /** 💥 持久化 VLM 画面描述数据，确保重进项目后步骤2数据不丢失 */
      if (data.vlmFrames && Array.isArray(data.vlmFrames) && data.vlmFrames.length > 0) {
        metadata.vlmFrames = data.vlmFrames;
      }
      /** 💥 持久化步骤3解说文案数据，确保重进项目后文案不丢失 */
      if (data.scriptParagraphs && Array.isArray(data.scriptParagraphs) && data.scriptParagraphs.length > 0) {
        metadata.scriptParagraphs = data.scriptParagraphs;
      }
      if (data.scriptStyle) metadata.scriptStyle = data.scriptStyle;
      if (data.speechRate) metadata.speechRate = data.speechRate;
      if (data.pipelineParams) metadata.pipelineParams = data.pipelineParams;
      /** 🎭 风格包（人格 × 浓度）：对象型字段，空值判断用 !== undefined（默认包也是合法值） */
      if (data.stylePack !== undefined) metadata.stylePack = data.stylePack;
      /** 💥 持久化步骤4配音结果，确保重进项目后配音数据不丢失 */
      if (data.ttsResults && Array.isArray(data.ttsResults) && data.ttsResults.length > 0) {
        metadata.ttsResults = data.ttsResults;
      }
      if (data.ttsEngine) metadata.ttsEngine = data.ttsEngine;
      if (data.ttsVoiceId) metadata.ttsVoiceId = data.ttsVoiceId;
      /** 步骤4 合成语速（0.5~2.0）：独立键，避免与步骤3 文案基准语速 speechRate 相互覆盖 */
      if (typeof data.ttsSpeechRate === 'number' && data.ttsSpeechRate > 0) {
        metadata.ttsSpeechRate = data.ttsSpeechRate;
      }
      /** 🎭 句尾停顿（ms，0~400）：0 是合法值（不留气口），用 !== undefined 判断 */
      if (typeof data.ttsPauseMs === 'number' && data.ttsPauseMs >= 0) {
        metadata.ttsPauseMs = Math.min(400, Math.round(data.ttsPauseMs));
      }
      /** 🎭 音色手选标记：false 也是一等状态（恢复跟随），必须落盘 */
      if (typeof data.ttsVoiceManual === 'boolean') {
        metadata.ttsVoiceManual = data.ttsVoiceManual;
      }
      /** 🎭 情绪语气 / 🔊 响度统一：false 也是一等状态（用户主动关闭），用 typeof boolean 判断 */
      if (typeof data.ttsEmotionProsody === 'boolean') {
        metadata.ttsEmotionProsody = data.ttsEmotionProsody;
      }
      if (data.ttsEmotionStrength === 'weak' || data.ttsEmotionStrength === 'normal' || data.ttsEmotionStrength === 'strong') {
        metadata.ttsEmotionStrength = data.ttsEmotionStrength;
      }
      if (typeof data.ttsLoudnessNorm === 'boolean') {
        metadata.ttsLoudnessNorm = data.ttsLoudnessNorm;
      }
      /** 🎭 句尾停顿手调标记：false 也是一等状态（跟随风格包默认值），必须落盘 */
      if (typeof data.ttsPauseManual === 'boolean') {
        metadata.ttsPauseManual = data.ttsPauseManual;
      }
      /** 💥 持久化步骤5镜头匹配数据，确保重进项目后匹配结果/切片池/BGM 节拍不丢失 */
      if (data.matchResults && Array.isArray(data.matchResults) && data.matchResults.length > 0) {
        metadata.matchResults = ProjectRepository.sanitizeMatchResultsForPersist(data.matchResults);
      }
      if (data.videoChunks && Array.isArray(data.videoChunks) && data.videoChunks.length > 0) {
        metadata.videoChunks = data.videoChunks;
      }
      if (data.activeBgm === null) {
        // 显式删除 BGM：必须写 null，否则「非空才覆盖」会让旧 BGM 复活并污染步骤5 输入指纹
        metadata.activeBgm = null;
      } else if (data.activeBgm && typeof data.activeBgm === 'object' && data.activeBgm.id) {
        metadata.activeBgm = data.activeBgm;
      }
      if (data.beatTimestamps && Array.isArray(data.beatTimestamps) && data.beatTimestamps.length > 0) {
        metadata.beatTimestamps = data.beatTimestamps;
      }
      /** 输出明细（转场/码率/输出目录）：对象型字段，按 key 合并，允许 outputDir 置空 */
      if (data.exportSettings && typeof data.exportSettings === 'object') {
        metadata.exportSettings = { ...(metadata.exportSettings || {}), ...data.exportSettings };
      }
      /** 导出记录：路径/时间/大小等，整组覆盖（最多 50 条） */
      if (Array.isArray(data.exportRecords)) {
        metadata.exportRecords = data.exportRecords.slice(0, 50);
      }
      /** Auto-Pilot 开关：只接受 off/full，避免脏值让重开后行为不可预期 */
      if (data.autoPilotMode === 'off' || data.autoPilotMode === 'full') {
        metadata.autoPilotMode = data.autoPilotMode;
      }
      /**
       * 产物版本元数据（artifactStamps）：按产物键合并，避免主进程直写（只带步骤5 stamp）
       * 覆盖掉渲染层其它步骤的 rev。阶段2 起渲染层会整包写入，此处合并不影响最终态。
       */
      if (data.artifactStamps && typeof data.artifactStamps === 'object') {
        const existing = metadata.artifactStamps && typeof metadata.artifactStamps === 'object'
          ? metadata.artifactStamps
          : {};
        metadata.artifactStamps = {
          revs: { ...(existing.revs || {}), ...(data.artifactStamps.revs || {}) },
          stamps: { ...(existing.stamps || {}), ...(data.artifactStamps.stamps || {}) },
        };
      }
      /** 💥 持久化步骤5 AI 深度 BGM 推荐结果，确保重进项目后推荐不丢失 */
      if (data.deepRecommendation && typeof data.deepRecommendation === 'object'
          && !Array.isArray(data.deepRecommendation)) {
        metadata.deepRecommendation = data.deepRecommendation;
      }

      // 保存 mediaItems 到 metadata（因为 media 表主要用于视频，而关键帧和音频是临时的）
      if (data.mediaItems && Array.isArray(data.mediaItems)) {
        metadata.mediaItems = data.mediaItems;
      }

      const metadataString = JSON.stringify(metadata);
      this.db.prepare(`UPDATE projects SET metadata = ? WHERE id = ?`).run(metadataString, projectId);

      if (data.canvasData) {
        this.db.prepare(PROJECT_SQL.UPDATE_CANVAS_DATA).run({ 
          id: projectId, 
          canvasData: data.canvasData 
        });
      }

      if (data.roles && Array.isArray(data.roles)) {
        this.db.prepare(PROJECT_SQL.HARD_DELETE_ROLES).run({ projectId });
        const insertRole = this.db.prepare(PROJECT_SQL.INSERT_ROLE_FULL);
        /** 💥 关键修复：去重 roles 中相同 id 的条目，防止 UNIQUE constraint failed
         *  与 shots 去重逻辑一致（L330-336），跳过空 id 和重复 id */
        const seenRoleIds = new Set<string>();
        for (const role of data.roles) {
          if (!role.id || typeof role.id !== 'string' || !role.id.trim()) continue;
          if (seenRoleIds.has(role.id)) continue;
          seenRoleIds.add(role.id);
          insertRole.run({
            id: role.id, projectId, systemId: role.systemId || null, name: role.name || '', pronoun: role.pronoun || '',
            avatar: role.avatar || '', description: role.description || '', voiceId: role.voiceId || role.voice_id || '',
            mergedRoles: JSON.stringify(role.mergedRoles || []),
            // 🔧 修复 Missing named parameter "facesJson"：INSERT_ROLE_FULL SQL 要求 @facesJson
            // 旧版 bug：此处漏传 facesJson → better-sqlite3 抛异常 → saveFullProjectData 事务回滚
            //          → vlmFrames/shots 等全部没落盘 → 用户看到"重新进项目数据丢失"
            // 格式与 PipelineResultWriter L228-232 保持一致，loadFullProjectData L248-265 读取
            facesJson: JSON.stringify({
              representative: role.representative || null,
              faces: role.faces || [],
              faceCount: role.faceCount ?? (role.faces?.length || 0),
            }),
            // 🎭 P1 全局人物注册中心：持久化 global_character_id（可空）
            globalCharacterId: role.globalCharacterId || null,
            // 🎭 角色主次分级：持久化 tier（main/supporting/extra），缺失时降级为 null
            tier: role.tier || null,
          });
        }
      }

      if (data.shots || data.aiShots) {
        this.db.prepare(PROJECT_SQL.HARD_DELETE_SHOTS).run({ projectId });
        const insertShot = this.db.prepare(PROJECT_SQL.INSERT_SHOT_FULL);
        /** 💥 关键修复：去重 shots 和 aiShots 中相同 id 的条目，防止 UNIQUE constraint failed */
        const allShots = [...(Array.isArray(data.shots) ? data.shots : []), ...(Array.isArray(data.aiShots) ? data.aiShots : [])];
        const seenIds = new Set<string>();
        for (const shot of allShots) {
          /** 💥 关键修复：跳过 id 为 NULL/空/undefined 的 shot，防止写入 PRIMARY KEY 为 NULL 的脏数据
           *  历史bug：上游传入无 id 的 shot → INSERT_SHOT_FULL 写入 NULL id →
           *  后续 loadFullProjectData 中 s.id.startsWith('ai_shot_') 抛 TypeError 导致项目无法加载 */
          if (!shot.id || typeof shot.id !== 'string' || !shot.id.trim()) {
            console.warn('[ProjectRepository] 跳过无 id 的 shot，避免写入脏数据:', { projectId, time: shot.time, originalText: (shot.originalText || '').substring(0, 50) });
            continue;
          }
          if (seenIds.has(shot.id)) continue;
          seenIds.add(shot.id);
          insertShot.run({
            id: shot.id, projectId, episodeNum: 1, timeCode: shot.time || shot.time_code || '', duration: shot.duration || '',
            aiText: shot.aiText || shot.ai_text || '', originalText: shot.originalText || shot.original_text || '',
            roleId: shot.roleId || shot.role_id || null, originalRoleId: shot.originalRoleId || null, coverPath: shot.coverPath || '',
            reasoning: shot.reasoning || '', characters: JSON.stringify(shot.characters || []), camera: shot.camera || '',
            audioPath: shot.audioPath || '', audioDuration: shot.audioDuration || 0, alignStrategy: shot.alignStrategy || 'slow',
            startTime: shot.start || 0, endTime: shot.end || 0, audioEmotion: shot.audioEmotion || '',
            visionText: shot.visionText || '', contextFrames: JSON.stringify(shot.contextFrames || [])
          });
        }
      }
    });
    transaction();
  }

  public replaceAiShots(projectId: string, aiShots: any[]) {
    const transaction = this.db.transaction(() => {
      this.db.prepare(PROJECT_SQL.HARD_DELETE_AI_SHOTS).run({ projectId });
      const insertShot = this.db.prepare(PROJECT_SQL.INSERT_SHOT_FULL);
      for (const shot of aiShots) {
        const safeId = shot.id && shot.id.startsWith('ai_shot_') ? shot.id : `ai_shot_${shot.id}`;
        insertShot.run({
          id: safeId, projectId, episodeNum: 1, timeCode: shot.time || shot.time_code || '', duration: shot.duration || '',
          aiText: shot.aiText || shot.ai_text || '', originalText: shot.originalText || shot.original_text || '',
          roleId: shot.roleId || shot.role_id || null, originalRoleId: shot.originalRoleId || null, coverPath: shot.coverPath || '',
          reasoning: shot.reasoning || '', characters: JSON.stringify(shot.characters || []), camera: shot.camera || '',
          audioPath: shot.audioPath || '', audioDuration: shot.audioDuration || 0, alignStrategy: shot.alignStrategy || 'slow',
          startTime: shot.start || 0, endTime: shot.end || 0, audioEmotion: shot.audioEmotion || '',
          visionText: shot.visionText || '', contextFrames: JSON.stringify(shot.contextFrames || [])
        });
      }
    });
    transaction();
  }

  public updateShotFeatures(shotId: string, features: { visionText?: string, audioEmotion?: string }) {
    if (features.visionText !== undefined) {
      this.db.prepare(PROJECT_SQL.UPDATE_SHOT_VISION).run({ visionText: features.visionText, id: shotId });
    }
    if (features.audioEmotion !== undefined) {
      this.db.prepare(PROJECT_SQL.UPDATE_SHOT_AUDIO).run({ audioEmotion: features.audioEmotion, id: shotId });
    }
  }

  /**
   * 仅更新画布数据
   */
  public updateCanvasDataOnly(projectId: string, canvasData: string) {
    this.db.prepare(PROJECT_SQL.UPDATE_CANVAS_DATA).run({
      id: projectId,
      canvasData: canvasData
    });
  }

  /**
   * 更新项目封面
   */
  public updateCover(projectId: string, coverPath: string) {
    this.db.prepare(PROJECT_SQL.UPDATE_COVER).run({
      projectId,
      coverPath
    });
  }

  /** 💥【持久化打通 1】：完工写盘大闸。将生成的 ASR 字幕、音轨文件物理路径安全持久化更新入 projects 主表 */
  public updateQuickCardMetadata(projectId: string, extractedData: any): boolean {
    try {
      // 💥 关键修复：合并现有 metadata（不再粗暴覆盖整个列！）
      const project = this.findById(projectId);
      let existingMetadata: any = {};
      if (project?.metadata) {
        try {
          existingMetadata = typeof project.metadata === 'string'
            ? JSON.parse(project.metadata) : project.metadata;
        } catch {}
      }

      const metadataString = JSON.stringify({
        ...existingMetadata,
        videoPath: extractedData.videoPath || existingMetadata.videoPath || '',
        vocalPath: extractedData.vocalPath || existingMetadata.vocalPath || '',
        backgroundPath: extractedData.backgroundPath || existingMetadata.backgroundPath || '',
        asrLines: extractedData.asrLines || existingMetadata.asrLines || [],
        frameCount: extractedData.frameCount || existingMetadata.frameCount || 0,
        /** 💥 持久化帧路径数组，确保重进项目帧预览不丢失 */
        framePaths: extractedData.framePaths || existingMetadata.framePaths || [],
        updatedAt: Date.now()
      });

      // 极致性能：直接强刷主表的元数据列，消灭 [JobScheduler] 状态回写失败
      // 🔧 修复 P2-B：移除不存在的 video_path 列引用
      // 旧版 bug：projects 表 DDL（001_initial_schema.sql）无 video_path 列，
      //          该 SQL 执行时会抛 SQLITE_ERROR: no such column: video_path
      //          videoPath 已写入 metadata JSON，读取端 findQuickProjectById 从 metadata 解析即可
      const result = this.db.prepare(`
        UPDATE projects
        SET metadata = ?, status = 'analyzed'
        WHERE id = ?
      `).run(metadataString, projectId);

      AppLogger.info('ProjectRepository', `项目 [${projectId}] 核心影音资产在 100% 完工时安全写盘成功！`);
      return result.changes > 0;
    } catch (error: any) {
      console.error('[SQLite 完工状态回写意外流产]:', error);
      return false;
    }
  }

  /** 💥【持久化打通 2】：自愈拉盘大闸。重新进场第一毫秒，完美还原 assets 状态，阻击 undefined 发生 */
  public findQuickProjectById(id: string): any {
    try {
      const project = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
      if (!project) return null;

      // 如果有历史遗留的独立轨道资产，做向前兼容，保底令前端接收到的 shots 绝非 undefined
      let shots = [];
      try {
        // 🔧 修复 P2：表名应为 shots（见 migrations/001_initial_schema.sql），旧版误写 project_shots 导致查询抛错
        //   抛错后走 catch 分支回退到 metadata.shots，但 metadata 是 JSON 字符串字段，shots 通常缺失 → 返回空数组
        //   修复后：直接查 shots 表，命中索引 idx_shots_project_id
        shots = this.db.prepare('SELECT * FROM shots WHERE project_id = ? AND is_deleted = 0 ORDER BY time_code ASC, start_time ASC').all(id) || [];
      } catch {
        const meta = (project as any).metadata ? JSON.parse((project as any).metadata) : {};
        shots = meta.shots || [];
      }

      // 🔧 修复 P2-B：videoPath 从 metadata JSON 解析（projects 表无 video_path 列）
      // 旧版 bug：SELECT * 不含 video_path 列，始终返回 undefined
      const meta = (project as any).metadata
        ? (typeof (project as any).metadata === 'string'
            ? JSON.parse((project as any).metadata)
            : (project as any).metadata)
        : {};

      return {
        id: (project as any).id,
        name: (project as any).name,
        videoPath: meta.videoPath || '',
        // 🔧 修复 P0：补 coverPath 字段，修复 duplicateProject 复制项目时封面丢失
        //   旧版 bug：返回对象不含 coverPath → duplicate 时 oldProject.coverPath 为 undefined
        coverPath: (project as any).cover_path || null,
        metadata: (project as any).metadata,
        // 🔧 修复 P0：补 canvasData 字段，修复 loadFullProjectData canvas_data 恢复通道失效
        //   旧版 bug：SELECT * 拿到 canvas_data 但返回时丢弃 → loadFullProjectData 中
        //   `if (project.canvasData)` 永远 false → canvas_data 恢复逻辑完全失效（死代码）
        //   导致：handleBeforeUnload 保存到 canvas_data 的字段（stepStatuses/asrLines/...）全部丢失
        canvasData: (project as any).canvas_data || null,
        // 🎬 P2-A 剧集层：返回 show_id / episode_number（NULL 表示独立项目，向后兼容）
        showId: (project as any).show_id ?? null,
        episodeNumber: (project as any).episode_number ?? null,
        shots: shots
      };
    } catch (error) {
      console.error('[SQLite 仓储层读盘崩溃]:', error);
      return null;
    }
  }

  /**
   * 裁剪匹配结果中的大字段（visionEmbedding/colorHistogram/clipZhEmbedding 为 CLIP 计算中间产物，可达 512 维），
   * 避免写入 metadata 后 JSON 体积臃肿。前端仅消费 id/startMs/endMs/coverPath/filePath 等轻量字段。
   * 🔧 P1-5 修正：补裁 clipZhEmbedding（KM 图像特征缓存回写后随 chunkData 透传，漏裁会导致
   *   match_results JSON 被 512 维浮点数组塞满，单条可达数十 KB）。
   * @param results 原始匹配结果数组
   * @returns 裁剪 chunkData 后的匹配结果数组（不修改原数组）
   */
  static sanitizeMatchResultsForPersist(results: any[]): any[] {
    return results.map((m: any) => {
      if (!m || !m.chunkData || typeof m.chunkData !== 'object') return m;
      const { visionEmbedding, colorHistogram, clipZhEmbedding, ...lightChunkData } = m.chunkData;
      return { ...m, chunkData: lightChunkData };
    });
  }
}
