// 📁 src/main/engine/PipelineEngine.ts
import { AppLogger } from '../core/AppLogger';
import { LOG_TAGS } from '../../modules/infra/logger/LogConstants';
import { PipelineTask, PipelinePayload, TaskProgressPayload } from '../../shared/types';
import { INodeStrategy, ExecutionContext } from './strategies/BaseNodeStrategy';
import { VisionExtractStrategy } from './strategies/VisionExtractStrategy';
import { ScriptGenStrategy } from './strategies/ScriptGenStrategy';
import { TTSStrategy } from '../../modules/pipeline/step4-tts/backend/Strategy';
import { FaceDetectStrategy } from './strategies/FaceDetectStrategy';
import { SemanticAnalyzeStrategy } from './strategies/SemanticAnalyzeStrategy';
import { SentimentAnalyzeStrategy } from './strategies/SentimentAnalyzeStrategy';
import { LLMProcessorStrategy } from './strategies/LLMProcessorStrategy';
import { ClusterFacesStrategy } from './strategies/ClusterFacesStrategy';
import { ClipSemanticStrategy } from './strategies/ClipSemanticStrategy';
import { SemanticFlowStrategy } from './strategies/SemanticFlowStrategy';
import { Step1MaterialStrategy } from '../../modules/pipeline/step1-material/backend/Strategy';

import { PathManager } from '../utils/pathManager';
import { generateStateHash } from '../utils/crypto';
import { FRAMES_CACHE_VERSION, AUDIO_ISOLATE_CACHE_VERSION } from '../utils/cacheVersion';
import { WorkflowService } from '../services/WorkflowService';
import { EngineStateGuard } from '../core/EngineStateGuard';
import { ExceptionHub } from '../core/ExceptionHub';
import { AIDaemon } from '../core/AIDaemon';
import { ProgressAccumulator } from './ProgressAccumulator';
import { SQLiteConnection } from '../../modules/infra/database/SQLiteConnection';
import { CONTENT_KIND_VALUES, type PipelineParams } from '../../shared/types/entities/editor';
import * as path from 'path';
import * as fs from 'fs';

export class PipelineEngine {
  private strategyRegistry: Map<string, INodeStrategy> = new Map();
  private isAborted = false;
  /** Fix 10: 当前管线的 AbortController，用于向子进程/HTTP 请求传播取消信号 */
  private abortController: AbortController | null = null;
  /** L2 全局进度归一化器：线性管线（executePipeline）专属，DAG 并行模式不接入 */
  private accumulator: ProgressAccumulator | null = null;

  constructor() {
    // 💥 注册点：符合 OCP 原则，未来新增节点仅需在此添加一行
    this.register(new VisionExtractStrategy());
    this.register(new ScriptGenStrategy());
    this.register(new TTSStrategy());
    this.register(new FaceDetectStrategy());
    this.register(new SemanticAnalyzeStrategy());
    this.register(new SentimentAnalyzeStrategy());
    this.register(new LLMProcessorStrategy());
    this.register(new ClusterFacesStrategy());
    this.register(new ClipSemanticStrategy());
    this.register(new SemanticFlowStrategy());
    this.register(new Step1MaterialStrategy());
  }

  private register(strategy: INodeStrategy) {
    this.strategyRegistry.set(strategy.nodeType, strategy);
  }

  public abort() {
    this.isAborted = true;
    // Fix 10: 触发 AbortController，让所有正在运行的子进程/HTTP 请求立即中止
    this.abortController?.abort();
    this.abortController = null;
    EngineStateGuard.forceReset(); // 💥 全局熔断时清空所有算力锁
    AppLogger.warn(LOG_TAGS.SCHEDULER, '🛑 收到全局熔断指令，算力锁已全部清空');
  }

  /** V1.1: 读取项目级 8 维解说控制参数 + 语速
   *  🔧 修复：此前无条件返回硬编码默认值 → 步骤3 画布上用户选择的解说占比/原声策略/
   *     节奏/情绪/钩子/目标篇幅/语速全部失效（这些值已随项目 metadata 持久化，但引擎从不读取）。
   *     现按 projectId 读 metadata.pipelineParams + metadata.speechRate，非法值回退默认。
   */
  private loadPipelineParams(projectId?: string): PipelineParams {
    const defaults: PipelineParams = {
      narrativePerspective: 'third',
      narrationRatio: 0.8,
      rhythmMode: 'mixed',
      /** 缺省体裁：剧集；用户直选后随 metadata 持久化 */
      contentKind: 'series',
      emotionTone: 'neutral',
      hookIntensity: 0.7,
      targetNarrationDurationSec: 0,
      targetDurationSec: 0,
    };
    if (!projectId) return defaults;

    try {
      const row = SQLiteConnection.getInstance().getDB()
        .prepare('SELECT metadata FROM projects WHERE id = ?')
        .get(projectId) as any;
      if (!row?.metadata) return defaults;

      const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
      const raw: Record<string, any> = meta?.pipelineParams || {};
      const clamp01 = (v: any, fb: number): number =>
        typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fb;
      const nonNeg = (v: any, fb: number): number =>
        typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fb;
      const pick = <T extends string>(v: any, allowed: readonly T[], fb: T): T =>
        allowed.includes(v) ? v : fb;

      const params: PipelineParams = {
        narrativePerspective: pick(raw.narrativePerspective, ['third', 'first', 'second'] as const, defaults.narrativePerspective),
        narrationRatio: clamp01(raw.narrationRatio, defaults.narrationRatio),
        rhythmMode: pick(raw.rhythmMode, ['short_fast', 'mixed', 'slow_soothing'] as const, defaults.rhythmMode),
        contentKind: pick(raw.contentKind, CONTENT_KIND_VALUES, defaults.contentKind ?? 'series'),
        emotionTone: pick(raw.emotionTone, ['neutral', 'emotional', 'suspense', 'epic', 'comedy'] as const, defaults.emotionTone),
        hookIntensity: clamp01(raw.hookIntensity, defaults.hookIntensity),
        targetNarrationDurationSec: nonNeg(raw.targetNarrationDurationSec, 0),
        targetDurationSec: nonNeg(raw.targetDurationSec, 0),
      };
      if (raw.audioStrategy) {
        const valid = ['smart_keep', 'pure_narration', 'original_focus'] as const;
        if (valid.includes(raw.audioStrategy)) params.audioStrategy = raw.audioStrategy;
      }
      if (raw.vibePreset) params.vibePreset = raw.vibePreset;
      // 📝 用户创作描述：首页输入框带入，随 metadata.pipelineParams 持久化，运行期原样传给步骤3
      if (typeof raw.creativeBrief === 'string' && raw.creativeBrief.trim()) {
        params.creativeBrief = raw.creativeBrief;
      }
      const speechRate = Number(meta?.speechRate);
      if (Number.isFinite(speechRate) && speechRate > 0) params.speechRate = speechRate;

      AppLogger.info(LOG_TAGS.SCHEDULER,
        `[V1.1] 载入项目解说参数: 视角=${params.narrativePerspective}｜原声档=${params.audioStrategy || 'n/a'}`
        + `｜解说占比=${params.narrationRatio}｜语速=${params.speechRate || 'n/a'}｜目标篇幅=${params.targetDurationSec}s`);
      return params;
    } catch (e: any) {
      AppLogger.warn(LOG_TAGS.SCHEDULER, `[V1.1] 读取项目解说参数失败，回退默认值: ${e.message}`);
      return defaults;
    }
  }

  /** V1.1: 从 WorkflowService 加载 DAG 并执行 — 支持拓扑排序与并行调度 */
  async executeFromWorkflow(
    projectId: string,
    onProgressUpdate: (progressData: TaskProgressPayload) => void
  ): Promise<any> {
    this.isAborted = false;
    this.abortController = new AbortController();

    /** 🔧 P1 #7：DAG 启动前先 fire-and-forget 预调 daemon（/health 拉活），
     *   让第一波节点（VisionExtract / TTS / SemanticAnalyze 等）到达时 AI Runtime 已经是热的。
     *   不 await，避免阻塞立即进入 DAG 拓扑调度。 */
    void AIDaemon.getInstance().ensureWarm();

    const workflowService = new WorkflowService();
    const snapshot = workflowService.load(projectId);

    if (!snapshot || snapshot.nodes.length === 0) {
      AppLogger.warn(LOG_TAGS.SCHEDULER, `[V1.1] 工程 ${projectId} 无可用工作流快照，回退到空序列`);
      return {};
    }

    const { nodes, edges } = snapshot;

    const inDegree = new Map<string, number>();
    const adjacency = new Map<string, string[]>();
    nodes.forEach(n => { inDegree.set(n.id, 0); adjacency.set(n.id, []); });
    edges.forEach(e => {
      adjacency.get(e.source)?.push(e.target);
      inDegree.set(e.target, (inDegree.get(e.target) || 0) + 1);
    });

    const context: ExecutionContext = {
      projectId,
      bus: new Map<string, any>(),
      pipelineParams: this.loadPipelineParams(projectId),
      signal: this.abortController.signal,
    };

    const ready: string[] = [];
    nodes.forEach(n => { if ((inDegree.get(n.id) || 0) === 0) ready.push(n.id); });

    AppLogger.info(LOG_TAGS.SCHEDULER, `[V1.1] DAG 拓扑就绪，入口节点数: ${ready.length}, 总节点: ${nodes.length}`);

    const nodeMap = new Map(nodes.map(n => [n.id, n]));
    const completed = new Set<string>();

    while (ready.length > 0) {
      if (this.isAborted) break;

      const batch = [...ready];
      ready.length = 0;

      const batchPromises = batch.map(async (nodeId) => {
        if (this.isAborted) return;

        const node = nodeMap.get(nodeId);
        if (!node) return;

        const rawActionType = node.data?.actionType || node.type;
        const actionType: string = typeof rawActionType === 'string' ? rawActionType : '';
        const strategy = this.strategyRegistry.get(actionType);
        if (!strategy) {
          AppLogger.warn(LOG_TAGS.SCHEDULER, `[V1.1] 跳过未知节点类型: ${actionType} (${nodeId})`);
          completed.add(nodeId);
          return;
        }

        try {
          // 算力互斥锁：阻断并发重叠
          if (!EngineStateGuard.acquire(nodeId, actionType)) {
            AppLogger.warn(LOG_TAGS.SCHEDULER, `[V1.1] 节点 ${nodeId} 被算力互斥锁拦截，跳过本次执行`);
            // 不标记 completed，下游节点不会被调度，避免读到 undefined 数据
            return;
          }

          const task: PipelineTask = {
            nodeId,
            actionType,
            label: typeof node.data?.label === 'string' ? node.data.label : actionType,
            dependsOn: [],
            mergedInputs: {},
            params: (node.data as Record<string, unknown>) || {},
          };
          const result = await this.executeNodeTask(strategy, task, context, onProgressUpdate);
          if (result && result._failed === true && strategy.isRecoverable) {
            onProgressUpdate({
              nodeId, progress: 100, status: 'degraded',
              message: `${actionType} 降级通过`,
              results: result,
            });
          }
        } catch (error: any) {
          // 💥 Layer 5 异常归一化：将原始错误转换为 I18N Key 契约载荷
          const i18nPayload = ExceptionHub.normalize(error);
          AppLogger.error(LOG_TAGS.SCHEDULER, `[V1.1] 节点 ${nodeId} 异常归一化: ${i18nPayload.titleKey}`, error);

          if (!strategy.isRecoverable) throw error;
          AppLogger.warn(LOG_TAGS.SCHEDULER, `[V1.1] 节点 ${nodeId} 可恢复失败:`, error.message);
        } finally {
          // 💥 铁律释放算力锁
          EngineStateGuard.release(nodeId);
        }
      });

      await Promise.all(batchPromises);
      batch.forEach(id => completed.add(id));

      batch.forEach(nodeId => {
        (adjacency.get(nodeId) || []).forEach(nextId => {
          const currentDeg = inDegree.get(nextId) || 1;
          const newDeg = currentDeg - 1;
          inDegree.set(nextId, newDeg);
          if (newDeg === 0) ready.push(nextId);
        });
      });
    }

    if (completed.size < nodes.length) {
      if (!this.isAborted) {
        AppLogger.warn(LOG_TAGS.SCHEDULER, `[V1.1] DAG 存在未完成的节点 (可能因循环依赖)`);
      }
    }

    return Object.fromEntries(context.bus);
  }

  /**
   * 执行完整的 DAG 任务序列（兼容旧接口）
   */
  public async execute(
    payload: any,
    sender: Electron.WebContents
  ): Promise<any> {
    return await this.executePipeline(
      payload,
      (progressData: TaskProgressPayload) => {
        if (sender && !sender.isDestroyed()) {
          sender.send('engine:pipeline-progress', progressData);
        }
      }
    );
  }

  /**
   * 执行完整的 DAG 任务序列
   */
  public async executePipeline(
    payload: PipelinePayload,
    onProgressUpdate: (progressData: TaskProgressPayload) => void
  ): Promise<any> {
    this.isAborted = false;
    this.abortController = new AbortController();
    
    /** 🔧 P1 #7：线性序列启动前先 fire-and-forget 预调 daemon，
     *   第一波 Step1 / VisionExtract 节点执行时 daemon 进程/模型已热。
     *   不 await，避免阻塞节点准备。 */
    void AIDaemon.getInstance().ensureWarm();

    // 💥 核心：建立贯穿整个管线的总线，节点连线的数据传递全靠它
    const context: ExecutionContext = {
      projectId: payload.projectId,
      bus: new Map<string, any>(),
      pipelineParams: this.loadPipelineParams(payload.projectId),
      signal: this.abortController.signal,
    };

    // 如果前端传了 sourceMedia，直接将其注入总线作为起始点
    if (payload.sourceMedia) {
      context.bus.set('source_root', { filePath: payload.sourceMedia });
    }

    // 💥 架构最优解：宽容拆包 (Postel's Law)
    let sequence: any[] = [];
    if (Array.isArray(payload)) {
      sequence = payload;
    } else if (payload && typeof payload === 'object') {
      sequence = payload.sequence || (payload as any).actions || [];
      
      if (!sequence || !Array.isArray(sequence)) {
        if ((payload as any).action && (payload as any).nodeId) {
          AppLogger.info(LOG_TAGS.SCHEDULER, `[智能拆包] 检测到单兵任务，已自动封装为序列: ${(payload as any).action}`);
          sequence = [payload]; // 动态包装成长度为 1 的序列
        }
      }
    }

    if (!sequence || sequence.length === 0) {
      AppLogger.warn(LOG_TAGS.SCHEDULER, '[PipelineEngine] 拆包后执行序列依然为空，已安全拦截');
      return {};
    }

    AppLogger.info(LOG_TAGS.SCHEDULER, `🚀 开始执行工作流，共 ${sequence.length} 个节点`);

    // 💥 L2 全局进度归一化：静态经验权重表（裁定 #4，仅覆盖步骤2~5；
    //   步骤1 走独立 media:process 通道，进度由 subStepProgresses 独立显示，不在此列）
    this.accumulator = new ProgressAccumulator();
    /** 按 actionType 匹配的真实耗时权重：步骤2 视觉2 / 步骤3 文案4.5 / 步骤4 TTS 1.5 / 步骤5 匹配2 */
    const STEP_WEIGHTS: Record<string, number> = {
      'vision-extract': 2,
      'script-gen': 4.5,
      'tts-synthesize': 1.5,
      'semantic-analyze': 2,
    };
    const weights: Record<string, number> = {};
    for (const t of sequence) {
      weights[t.nodeId] = STEP_WEIGHTS[t.actionType || t.type] ?? 1;
    }
    this.accumulator.register(sequence.map((t) => ({ nodeId: t.nodeId })), weights);

    for (const task of sequence) {
      if (this.isAborted) break;

      const actionType = task.actionType || task.type;
      const strategy = this.strategyRegistry.get(actionType);
      
      if (!strategy) {
        if (actionType === 'frame-extract') {
          const legacyStrategy = this.strategyRegistry.get('vision-extract');
          if (legacyStrategy) {
            task.actionType = 'vision-extract';
            await this.executeNodeTask(legacyStrategy, task, context, onProgressUpdate);
            continue;
          }
        }
        AppLogger.warn(LOG_TAGS.SCHEDULER, `跳过未知算力节点: ${actionType}`);
        continue;
      }

      try {
        // 💥 Layer 3 状态守卫：算力互斥锁，阻断并发重叠
        if (!EngineStateGuard.acquire(task.nodeId, actionType)) {
          AppLogger.warn(LOG_TAGS.SCHEDULER, `[状态红线] 节点 ${task.nodeId} 被算力互斥锁拦截，跳过`);
          continue;
        }

        const result = await this.executeNodeTask(strategy, task, context, onProgressUpdate);

        // 💥 recoverable 节点降级检测：节点返回 _failed 但 Pipeline 继续
        if (result && result._failed === true && strategy.isRecoverable) {
          const nodeType = strategy.nodeType;
          AppLogger.warn(LOG_TAGS.SCHEDULER, `[${task.nodeId}] 节点降级通过（${nodeType}），错误: ${result._error || '未知'}`);
          onProgressUpdate({
            nodeId: task.nodeId,
            progress: 100,
            /** 降级节点也固定到区间终点（防丢尾），保证后续节点接续推进 */
            globalProgress: this.accumulator ? this.accumulator.settle(task.nodeId) : 100,
            status: 'degraded',
            message: `${nodeType} 降级跳过（可在审阅模式中手动重试）`,
            results: result
          });
          continue;
        }
      } catch (error: any) {
        // 💥 Layer 5 异常归一化：将原始错误转换为 I18N Key 契约载荷
        const i18nPayload = ExceptionHub.normalize(error);
        AppLogger.error(LOG_TAGS.SCHEDULER, `工作流在节点 [${task.nodeId}] 发生致命异常 (I18N: ${i18nPayload.titleKey})`, error);

        // 💥 通过进度回调下发 I18N 载荷到前端
        onProgressUpdate({
          nodeId: task.nodeId,
          progress: 100,
          /** 错误节点固定到区间终点（防丢尾），保证进度不因失败而停滞 */
          globalProgress: this.accumulator ? this.accumulator.settle(task.nodeId) : 100,
          status: 'error',
          message: i18nPayload.titleKey,
          results: ExceptionHub.toIPCPayload(i18nPayload),
        });

        throw error;
      } finally {
        // 💥 铁律释放算力锁
        EngineStateGuard.release(task.nodeId);
      }
    }

    // 💥 白屏保护：管线无产出时注入空结果兜底，防止前端白屏
    if (context.bus.size === 0) {
      AppLogger.warn(LOG_TAGS.SCHEDULER, '[PipelineEngine] 管线无产出，注入白屏保护兜底');
      context.bus.set('_whitescreen_safeguard', {
        frames: { count: 0, paths: [] },
        audio: { separated: false },
        asr: { lines: [] },
        faces: { roles: [] },
      });
    }

    return Object.fromEntries(context.bus); // 返回总线上所有产物
  }

  private async executeNodeTask(
    strategy: INodeStrategy,
    task: PipelineTask,
    context: ExecutionContext,
    onProgressUpdate: (progressData: TaskProgressPayload) => void
  ): Promise<any> {
    return await strategy.execute(task, context, (progress, status, results, subStepMeta) => {
      /** L2 全局归一化：节点内部进度映射为全局进度（单调保护），载荷同时保留节点内进度与全局进度 */
      const globalProgress = this.accumulator ? this.accumulator.map(task.nodeId, progress) : progress;
      const payload: TaskProgressPayload = {
        nodeId: task.nodeId,
        progress,
        globalProgress,
        status,
        message: status || `节点运行中...`,
        results
      };
      // 🆕 子步骤进度：透传步骤1各子业务的真实局部进度（frames/audio/whisper/faces）
      if (subStepMeta) {
        payload.subStep = subStepMeta.subStep;
        payload.subStepProgress = subStepMeta.subStepProgress;
      }
      onProgressUpdate(payload);

      // 当节点产出包含段落唯一主键 id 的数据时，额外推送到故事板卡片通道
      // ✅ 身份键统一：段落卡片唯一真源为 id（出生处 seg_N 全局唯一），不再消费 shotId
      if (progress === 100 && Array.isArray(results) && !task.nodeId?.includes('tts')) {
        for (const item of results) {
          if (item && (typeof item.id === 'string' && item.id)) {
            onProgressUpdate({
              nodeId: `shot:${item.id}`,
              progress: 100,
              status: 'shot-data',
              message: `镜头卡片数据就绪`,
              results: { shotId: item.id, data: item },
            });
          }
        }
      }
    });
  }

  /**
   * 缓存探针：供前端项目启动时静默调用，只检查缓存不执行真实算力
   */
  async probeCache(payload: any): Promise<any> {
    const results: any = {};
    const simulatedBus = new Map<string, any>();
    
    let sequence: any[] = [];
    if (Array.isArray(payload)) {
      sequence = payload;
    } else if (payload && typeof payload === 'object') {
      sequence = payload.sequence || payload.actions || [];
    }

    const projectId = payload?.projectId || 'default-project';

    for (const task of sequence) {
      const nodeId = task.nodeId;
      const actionType = task.actionType || task.type;
      void actionType;
      const dependsOn = task.dependsOn || task.dependencies || [];
      
      let mergedInputs: Record<string, any> = {};
      
      if (task.mergedInputs) {
        Object.assign(mergedInputs, task.mergedInputs);
      }
      
      for (const parentId of dependsOn) {
        if (simulatedBus.has(parentId)) {
          Object.assign(mergedInputs, simulatedBus.get(parentId));
        }
      }

      const targetMedia = mergedInputs.mediaPath || payload?.sourceMedia;

      try {
        const cachedResult = await this.probeTaskCache(task, projectId, targetMedia, mergedInputs, simulatedBus);
        if (cachedResult) {
          results[nodeId] = cachedResult;
          simulatedBus.set(nodeId, cachedResult);
        }
      } catch (e) {
        // 探针遇到异常静默跳过
      }
    }
    return results;
  }

  private async probeTaskCache(
    task: any,
    projectId: string,
    targetMedia: string,
    _mergedInputs: Record<string, any>,
    _simulatedBus: Map<string, any>
  ): Promise<any> {
    const actionType = task.actionType || task.type;

    switch (actionType) {
      case 'frame-extract':
      case 'vision-extract': {
        const fps = task.params?.fps || 1;
        const strategy = task.params?.strategy || 'uniform';
        const threshold = task.params?.threshold || 0.3;

        const sourceMedia = targetMedia;
        if (!sourceMedia) return null;

        // 版本常量集中管理（utils/cacheVersion）：改抽帧算法只升常量即可让旧缓存失效；
        // projectId 参与指纹，双保险防止不同项目共享同一份帧缓存
        const cacheHash = generateStateHash(FRAMES_CACHE_VERSION, projectId, sourceMedia, fps, strategy, threshold);
        const hashedFramesDir = PathManager.getNodeL2CacheDir(projectId, task.nodeId, 'frames', cacheHash);

        if (fs.existsSync(hashedFramesDir)) {
          let existingFiles: string[] = [];
          try {
            existingFiles = fs.readdirSync(hashedFramesDir).filter(f => f.endsWith('.jpg'));
          } catch {
            AppLogger.warn(LOG_TAGS.SCHEDULER, `[${task.nodeId}] L2 缓存目录不可读: ${hashedFramesDir}`);
          }
          if (existingFiles.length > 0) {
            AppLogger.info(LOG_TAGS.SCHEDULER, `[${task.nodeId}] 🟢 探针命中视觉 L2 缓存 [${cacheHash}]`);
            return { frames: existingFiles.map(f => path.join(hashedFramesDir, f)) };
          }
        }
        return null;
      }

      case 'audio-separate': {
        const isolateType = task.params?.isolateType || 'vocals_bgm';
        const model = task.params?.model || 'htdemucs';
        const computeMode = task.params?.computeMode || 'local';

        const sourceMedia = targetMedia;
        if (!sourceMedia) return null;

        const cacheHash = generateStateHash(AUDIO_ISOLATE_CACHE_VERSION, projectId, sourceMedia, isolateType, model, computeMode);
        const hashedAudioDir = PathManager.getNodeL2CacheDir(projectId, task.nodeId, 'audio', cacheHash);

        if (fs.existsSync(hashedAudioDir)) {
          const existingVocal = fs.existsSync(path.join(hashedAudioDir, 'vocals.mp3'));
          const existingBgm = fs.existsSync(path.join(hashedAudioDir, 'bgm.mp3'));
          if (existingVocal && existingBgm) {
            AppLogger.info(LOG_TAGS.SCHEDULER, `[${task.nodeId}] 🟢 探针命中音频 L2 缓存 [${cacheHash}]`);
            return {
              vocalUrl: `magic://${projectId}/nodes/${task.nodeId}/audio/${cacheHash}/vocals.mp3`,
              bgmUrl: `magic://${projectId}/nodes/${task.nodeId}/audio/${cacheHash}/bgm.mp3`
            };
          }
        }
        return null;
      }

      default:
        return null;
    }
  }
}
