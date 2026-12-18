// 📁 路径: src/shared/utils/IpcConstants.ts
// 💥 统一管理：全站 IPC 通信频道唯一真相源 (SSOT)

export const IPC_CHANNELS = {
  // --- 系统与通用 ---
  SYSTEM_GET_PATHS: 'system:getPaths',
  SYSTEM_RESIZE: 'system:resize-window',
  SYSTEM_CLOSE: 'window-close',
  SYSTEM_MINIMIZE: 'window-minimize',
  SYSTEM_MAXIMIZE: 'window-maximize',
  SYSTEM_SETTING_GET: 'settings:get',
  SYSTEM_SETTING_SET: 'settings:set',
  SYSTEM_OPEN_DIR: 'dialog:openDirectory',
  SYSTEM_OPEN_MEDIA: 'dialog:openMedia',
  SYSTEM_OPEN_MEDIA_FOLDER: 'dialog:openMediaFolder',

  // --- 窗口控制 (main process native window buttons) ---
  WINDOW_SWITCH_VIEW: 'switch-view',
  WINDOW_MINIMIZE: 'window-minimize',
  WINDOW_MAXIMIZE: 'window-maximize',
  WINDOW_CLOSE: 'window-close',
  APP_READY: 'app-is-ready',

  // --- 媒体管理 ---
  MEDIA_IMPORT: 'media:import',
  MEDIA_UPDATE: 'media:update',
  MEDIA_PROCESS: 'media:process',
  MEDIA_EXTRACT_FRAMES: 'media:extractFrames',
  /** P0 新增：定点精准截图（独立 API，不再复用抽帧主流程 PRECISE_SINGLE） */
  MEDIA_SCREENSHOT_AT: 'media:screenshotAt',
  /** 首页暂存视频：按文件路径抽一帧作为封面（不建项目） */
  MEDIA_THUMBNAIL: 'media:thumbnail',
  MEDIA_CANCEL: 'media:cancelProcess',
  MEDIA_DELETE: 'media:delete',
  MEDIA_GET_BY_PROJECT: 'media:getByProject',
  /** 本地封面 data URL 通道（绕过 magic:// 协议图片合成黑：主进程读文件转 base64） */
  MEDIA_GET_IMAGE_DATA_URL: 'media:getImageDataUrl',
  /** 媒体探测：ffprobe 编码/码率 + fs.stat 体积，供播放器信息面板展示 */
  MEDIA_GET_INFO: 'media:getInfo',
  /** 时间线胶片缓存：按时间网格批量抽真实帧（可视区按需生成，磁盘复用） */
  MEDIA_TIMELINE_STRIP: 'media:timelineStrip',

  // --- 管线引擎 ---
  ENGINE_RUN_PIPELINE: 'engine:run-pipeline',
  ENGINE_RUN_V1_PIPELINE: 'engine:run-v1-pipeline',
  ENGINE_PIPELINE_PROGRESS: 'engine:pipeline-progress',
  ENGINE_ABORT_PIPELINE: 'engine:abort-pipeline',
  /** 🔧 2026-09-05：清空当前视频切片缓存（步骤5 UI"清空切片缓存"按钮，强制重切） */
  ENGINE_CLEAR_CHUNK_CACHE: 'engine:clear-chunk-cache',
  // 🔧 步骤5 手动替换切片：按一句解说文案做 TF-IDF 检索，返回语义相关切片候选池
  ENGINE_SEARCH_SLICES: 'engine:search-slices',
  ENGINE_PREFLIGHT: 'engine:preflight',
  ENGINE_REQUIRE_USER_ACTION: 'engine:require-user-action',
  ENGINE_RESUME_PIPELINE: 'engine:resume-pipeline',
  PIPELINE_RUN: 'pipeline:run',           // legacy alias
  PIPELINE_STOP: 'pipeline:stop',         // legacy alias
  PIPELINE_PROBE_CACHE: 'pipeline:probe-cache',
  PIPELINE_PROBE_RECOVERY: 'pipeline:probe-recovery',
  PIPELINE_RECOVERY_CONTINUE: 'pipeline:recovery-continue',
  PIPELINE_RECOVERY_ABANDON: 'pipeline:recovery-abandon',

  // --- 项目域 ---
  PROJECT_GET_BY_ID: 'project:get-by-id',
  PROJECT_LOAD_DATA: 'project:load-data',
  PROJECT_SAVE_DATA: 'project:save-data',
  PROJECT_CREATE: 'project:create',
  PROJECT_GET_RECENT: 'project:getRecent',
  PROJECT_GET_LIST: 'project:getList',
  PROJECT_DELETE: 'project:delete',
  PROJECT_RENAME: 'project:rename',
  PROJECT_DUPLICATE: 'project:duplicate',
  PROJECT_INSTANTIATE: 'project:instantiate',
  PROJECT_SAVE_CANVAS: 'project:save-canvas',
  PROJECT_UPDATE_SCRIPT_DELTA: 'project:update-script-delta',

  // --- 草稿自动保存 ---
  DRAFT_SHADOW_SAVE: 'draft:shadow-save',
  DRAFT_SHADOW_FLUSH: 'draft:shadow-flush',
  DRAFT_SYNC_TO_MAIN: 'draft:sync-to-main',

  // --- 系统与设置域 ---
  SETTINGS_GET: 'settings:get',                // alias of SYSTEM_SETTING_GET
  SETTINGS_SET: 'settings:set',                // alias of SYSTEM_SETTING_SET
  SYSTEM_GET_SETTINGS: 'system:getSettings',
  SYSTEM_SAVE_SETTINGS: 'system:saveSettings',
  SYSTEM_TEST_LLM: 'system:testLLM',
  SYSTEM_MIGRATE: 'system:migrateProjects',
  SYSTEM_LOG: 'system:log',
  // 🔧 V7 新增：健康检查详情查询（数据库/本地模型等子项详情）
  SYSTEM_GET_DB_DETAIL: 'system:getDbDetail',

  // --- 任务调度域 ---
  TASK_GET_ALL: 'task:getAll',
  TASK_GET_ACTIVE: 'jobs:getActiveTasks',
  TASK_CANCEL: 'jobs:cancel',
  GET_NODE_OUTPUT: 'task:get-node-output',

  // --- AI 算力域 ---
  AI_TEST_NETWORK: 'ai:testNetwork',
  // 拉取账户可用模型列表（OpenAI 兼容 /models 接口）
  AI_FETCH_MODELS: 'ai:fetchModels',
  AI_TEST_TTS: 'ai:testTTS',
  AI_CHAT: 'ai:chat',
  AI_CHAT_STREAM: 'ai:chat-stream',
  AI_SCRIPT_PROGRESS: 'ai:script-progress',
  AI_GET_HISTORY: 'ai:get-history',
  AI_GENERATE_TTS: 'ai:generateTTS',
  AI_RUN_SINGLE_TTS: 'ai:runSingleTTS',
  AI_RUN_GLOBAL_TTS: 'ai:runGlobalTTS',
  AI_VISION_SINGLE: 'ai:visionSingle',
  AI_EMOTION_SINGLE: 'ai:emotionSingle',
  // Python 依赖检查（供模型管理页展示 demucs/funasr 等是否已安装）
  AI_CHECK_DEPS: 'ai:checkDeps',
  AI_GENERATE_SCRIPT: 'ai:generateAiScript',
  /** 原声台词批量翻译：一次一批文本，返回等长译文数组 */
  AI_TRANSLATE_BATCH: 'ai:translateBatch',
  AI_STREAM_TEXT: 'ai:streamText',
  AI_SEARCH_SEMANTICS: 'ai:searchSemantics',
  AI_CHAT_REQUEST: 'ai:chatRequest',
  AI_SEARCH_BROLL: 'ai:searchBroll',
  AI_EXTRACT_FRAMES: 'ai:extractFrames',
  /** AI 深度 BGM 推荐：依据解说文案语义调用 LLM 生成个性化选曲 */
  AI_BGM_RECOMMEND: 'ai:bgmRecommend',
  /** P1 一键应用：下载曲库曲目到本地缓存 */
  AI_BGM_DOWNLOAD: 'ai:bgmDownload',
  /** 本地 BGM 曲库全量列表（按 tone 分组，供前端分类分页自选） */
  AI_BGM_LOCAL_LIST: 'ai:bgmLocalList',

  // --- AI 智能体流式域 ---
  AGENT_CHAT_INVOKE: 'agent:chatInvoke',
  AGENT_STREAM_START: 'agent:streamStart',
  AGENT_STREAM_CHUNK: 'agent:streamChunk',
  AGENT_TOOL_CALL: 'agent:toolCall',
  AGENT_STREAM_DONE: 'agent:streamDone',
  AGENT_STREAM_ERROR: 'agent:streamError',
  AGENT_GET_HISTORY: 'agent:getHistory',
  AGENT_MARK_EXECUTED: 'agent:markExecuted',

  // --- 导出域 ---
  EXPORT_VIDEO: 'export:video',
  EXPORT_JIANYING: 'export:jianying',          // legacy
  EXPORT_LOCAL_VIDEO: 'export:video',          // alias of EXPORT_VIDEO
  EXPORT_MP4_RENDER: 'export:mp4Render',       // V1.2 FFmpeg 渲染
  EXPORT_PUBLISH_PACKAGE: 'export:publishPackage', // V1.2 发布素材包
  EXPORT_SUBTITLE: 'export:subtitle',             // 字幕文件导出 (SRT/ASS)
  EXPORT_TXT: 'export:txt',                       // 文案 TXT 导出
  EXPORT_PROGRESS: 'export:progress',

  // --- 后端向前端的主动推送 ---
  EVENT_TASK_PROGRESS: 'task:progress',
  EVENT_TASK_COMPLETED: 'task:completed',
  EVENT_APP_NOTIFY: 'app:notify',
  EVENT_EXTRACTION_SUCCESS: 'event:extraction-success',
  EVENT_MEDIA_UPDATED: 'event:media-updated',
  // 🎬 封面增量广播:封面生成完成后单播指定项目,前端 patch state + cache-busting
  EVENT_COVER_UPDATED: 'event:cover-updated',
  EVENT_NODE_STATE_CHANGE: 'event:node-state-change',

  // 💥 断层3+4修复：管线错误与流式安全数据推送通道
  EVENT_PIPELINE_ERROR: 'event:pipeline-error',
  EVENT_STREAM_SAFE_CHUNK: 'event:stream-safe-chunk',
  // 故事板卡片精准流式推送通道
  EVENT_STREAM_TO_SHOT_CARD: 'event:stream-to-shot-card',

  // V1.0: 文件系统
  SYSTEM_OPEN_PATH: 'system:open-path',
  SYSTEM_OPEN_FILE: 'dialog:openFile',
  SYSTEM_READ_FILE: 'system:readFile',

  // 🔧 V8: 运行时依赖安装（pip install）
  SYSTEM_INSTALL_DEP: 'system:install-dep',                     // 触发安装，返回 task_id
  SYSTEM_INSTALL_DEP_PROGRESS: 'system:install-dep:progress',   // 主进程 → 渲染进程 推送进度

  // 🚀 阶段 3: GPU 加速管理（CUDA 版 torch 安装 + GPU 状态查询）
  SYSTEM_GPU_STATUS: 'system:gpu-status',                       // 查询 GPU/CUDA 状态
  SYSTEM_GPU_INSTALL_CUDA: 'system:gpu-install-cuda',           // 触发 CUDA 版 torch 安装
  SYSTEM_GPU_INSTALL_PROGRESS: 'system:gpu-install:progress',   // 主进程 → 渲染进程 推送安装进度

  // 🔧 V8: 安装依赖后重启 AI 运行时（让新装的包在 Python 进程中生效）
  SYSTEM_AI_RUNTIME_RESTART: 'system:ai-runtime-restart',

  // --- V1.1 工作流持久化 ---
  WORKFLOW_SAVE: 'workflow:save',
  WORKFLOW_LOAD: 'workflow:load',
  ENGINE_RUN_DAG_WORKFLOW: 'engine:run-dag-workflow',

  // --- V1.1 License 校验 ---
  LICENSE_VALIDATE: 'license:validate',
  LICENSE_STATUS: 'license:status',

  // --- V1.1 角色音色管理 ---
  ROLE_LIST: 'role:list',
  ROLE_UPDATE_VOICE: 'role:updateVoice',
  /** 🎭 P0.5+ 角色合并/拆分/删除/更新 */
  ROLE_UPDATE: 'role:update',
  ROLE_MERGE: 'role:merge',
  ROLE_UNMERGE: 'role:unmerge',
  ROLE_DELETE: 'role:delete',
  /** 🎭 P1 全局人物注册中心（跨集/跨项目人物复用） */
  GLOBAL_CHARACTER_LIST: 'globalCharacter:list',
  GLOBAL_CHARACTER_UPDATE: 'globalCharacter:update',
  GLOBAL_CHARACTER_DELETE: 'globalCharacter:delete',
  GLOBAL_CHARACTER_BIND: 'globalCharacter:bind',
  GLOBAL_CHARACTER_UNBIND: 'globalCharacter:unbind',
  GLOBAL_CHARACTER_FIND_LOCAL_ROLES: 'globalCharacter:findLocalRoles',
  /** 🎬 P2-A 剧集语义层（跨集项目组织） */
  SHOW_LIST: 'show:list',
  SHOW_CREATE: 'show:create',
  SHOW_UPDATE: 'show:update',
  SHOW_DELETE: 'show:delete',
  SHOW_FIND_PROJECTS: 'show:findProjects',
  SHOW_BIND_PROJECT: 'show:bindProject',
  SHOW_UNBIND_PROJECT: 'show:unbindProject',
  VOICE_PREVIEW: 'voice:preview',
  VOICE_LIST_BY_ENGINE: 'voice:listByEngine',

  // --- 反馈与通知总成 (Phase 8) ---
  FEEDBACK_TOAST: 'feedback:toast',
  FEEDBACK_MODAL: 'feedback:modal',
  FEEDBACK_INLINE: 'feedback:inline',
  FEEDBACK_GET: 'feedback:get',
  FEEDBACK_CLEAR: 'feedback:clear',

  // --- OP/ED 片头片尾自动识别总成（P1 启发/P2 指纹 两级编排，低置信结果转手动选择）---
  OPED_GET_STATE: 'oped:getState',           // 获取当前素材 trim 配置/手动锁/历史
  OPED_RUN_DETECT: 'oped:runDetect',         // 前端按钮「自动识别」→ 跑完整 P1→P2 编排并写 DB
  OPED_TOGGLE_LOCK: 'oped:toggleLock',       // 切换手动锁定（锁定后自动不再覆盖）
  OPED_ACCEPT_SUGGESTION: 'oped:acceptSuggestion',  // 点「接受建议」→ 某条历史建议以 USER_MANUAL 身份生效并锁定

  // --- 用户体系域 ---
  USER_REGISTER: 'user:register',
  USER_LOGIN: 'user:login',
  USER_LOGOUT: 'user:logout',
  USER_GET_PROFILE: 'user:getProfile',
  USER_UPDATE_PROFILE: 'user:updateProfile',
  USER_CHANGE_PASSWORD: 'user:changePassword',
  USER_CHECK_SESSION: 'user:checkSession',
  USER_ACTIVATE_VIP: 'user:activateVip',
  USER_GET_VIP_INFO: 'user:getVipInfo',

  // --- 模型管理域 ---
  MODEL_GET_LIST: 'model:getList',
  MODEL_DOWNLOAD: 'model:download',
  MODEL_DOWNLOAD_PROGRESS: 'model:downloadProgress',
  MODEL_UNINSTALL: 'model:uninstall',
  MODEL_CHECK_UPDATE: 'model:checkUpdate',
  MODEL_UPDATE: 'model:update',
  MODEL_SET_PATH: 'model:setPath',
  MODEL_BATCH_DOWNLOAD: 'model:batchDownload',
  MODEL_BATCH_UPDATE: 'model:batchUpdate',
  // 🔧 V7 新增：功能模块化 + 离线导入
  MODEL_GET_MODULE_LIST: 'model:getModuleList',
  MODEL_GET_CATEGORIES: 'model:getCategories',
  MODEL_IMPORT_FILE: 'model:importFile',

  // --- 管线模型映射域 ---
  PIPELINE_GET_NODE_MODEL_CONFIG: 'pipeline:getNodeModelConfig',
  PIPELINE_SET_NODE_MODEL: 'pipeline:setNodeModel',
  PIPELINE_RESET_NODE_MODEL: 'pipeline:resetNodeModel',
  PIPELINE_TEST_NODE_MODEL: 'pipeline:testNodeModel',

  // --- 设置扩展域 ---
  SETTINGS_GET_ALL: 'settings:getAll',
  SETTINGS_GET_BY_KEYS: 'settings:getByKeys',
  SETTINGS_RESET_ALL: 'settings:resetAll',
  SETTINGS_VALIDATE_PATH: 'settings:validatePath',

  // --- 分镜单 (S2 ShotSpec 工单) 域 ---
  /** 🎬 前端分镜单面板：幂等读取当前项目 `storyboard_orders.json`（缺文件/解析失败一律返回空，不抛错） */
  STORYBOARD_LOAD: 'storyboard:load',

  // --- V1.2 批量队列与出片 ---
  BATCH_QUEUE_ADD: 'batch:queueAdd',            // 批量添加渲染任务
  BATCH_QUEUE_START: 'batch:queueStart',        // 启动队列引擎
  BATCH_QUEUE_STATUS: 'batch:queueStatus',      // 查询队列状态
  BATCH_QUEUE_PAUSE: 'batch:queuePause',        // 暂停队列
  BATCH_QUEUE_REMOVE: 'batch:queueRemove',      // 移除单个任务
  BATCH_QUEUE_REORDER: 'batch:queueReorder',    // 重排任务顺序
  BATCH_QUEUE_RETRY: 'batch:queueRetry',        // 失败重试
  BATCH_PROGRESS: 'batch:progress',             // 推送队列进度

  // --- API Profiles (多 API 配置) ---
  API_PROFILE_GET_ALL: 'apiProfile:getAll',
  API_PROFILE_GET_BY_PROVIDER: 'apiProfile:getByProvider',
  API_PROFILE_CREATE: 'apiProfile:create',
  API_PROFILE_UPDATE: 'apiProfile:update',
  API_PROFILE_DELETE: 'apiProfile:delete',
  API_PROFILE_ACTIVATE: 'apiProfile:activate',
  API_PROFILE_TOGGLE_ENABLED: 'apiProfile:toggleEnabled',
  BINDING_GET_ALL: 'profileBinding:getAll',
  BINDING_GET_BY_TASK: 'profileBinding:getByTask',
  BINDING_UPSERT: 'profileBinding:upsert',
  // 🔧 修复 Bug3：删除 Profile 时清理关联绑定
  BINDING_CLEAR_BY_PROFILE: 'profileBinding:clearByProfileId',
  // 初始化配置：清理所有无效绑定（profileId 为空 / Profile 不存在 / modelName 已被删除）
  BINDING_CLEANUP_INVALID: 'profileBinding:cleanupInvalid',
} as const;
