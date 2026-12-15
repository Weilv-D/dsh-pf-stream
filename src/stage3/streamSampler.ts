/**
 * Stage 3 —— 流式采样引擎（pf_stream 主体，规格《三》《四》《六》）。
 *
 * 单遍顺序解码（decodeRangeStreaming）+ 逐帧感知 + 施密特状态机驱动：
 * - P 单元：MOTION 位移积分（A += α·d·ΔPTS/33.3，A ≥ S_eff 出一张 336 P）；
 * - F 单元：SETTLE 观察窗最清晰帧 / MOTION PEAK 擂台 / SWITCH 静态保底（黑场顺延 ≤300ms）；
 * - 四路流式发包：PATH_SETTLE / PEAK_FULL / PEAK_TIMEOUT / SWITCH_STATIC（DETERMINISTIC 在
 *   deterministicRouter）；M2 阶段全部 history_mode = 'initial'；
 * - R4 快定格：SWITCH 时 T_settle_eff 直写 80ms，首个 MOTION 或静态稳定后恢复基准；
 * - 停稳 F 单槽位覆盖：未发出的 pendingF 直接被更新的停稳帧替换
 *   （被覆盖的 F 从未发包，不产生 FUnitCache 条目，无需缓存清理）；
 * - 长静止心跳：每 5s（PTS）一条轻量 JSON，独立编号空间，不参与包龄计算；
 * - 时间判定全部基于 PTS（契约 5）；相同视频输入产出幂等事件流（case 19 断言）。
 */

import { decodeRangeStreaming } from '../stage0/decoder.js';
import {
  blockGridPos,
  blockWeights,
  createPerceptionContext,
  perceiveFrame,
  resetTemporalContext,
  toGray64x36,
} from '../stage1/perceive.js';
import {
  SchmittMachine,
  beatsArena,
  createClarityState,
  updateClarity,
  type ClarityState,
} from '../stage2/stateMachine.js';
import { classifySceneChange, isBlackOrBlownFrame } from '../stage2/switchDetector.js';
import { packCanvas, timelineHintLine, type PacketArtifact, type UnitInput } from '../stage4/canvasPacker.js';
import { applyViewport, planViewport } from '../stage4/viewport.js';
import { baselinesFromIntent, type StreamBaselines } from '../stage5/intent.js';
import { StreamController } from '../stage5/controller.js';
import type {
  CtrlTickLogEntry,
  PendingPUnit,
  ProbeResult,
  RoiHint,
  SessionIntent,
  StateMachineSnapshot,
  StreamCursor,
  TriggerPath,
} from '../types.js';
import type { RgbImage } from '../utils/image.js';
import { assistFocusShouldFire } from '../audio/sidecar.js';

export const STEP_MS = 33.3;
export const T_MERGE_MS = 50;
export const SWITCH_STATIC_MS = 250;
export const F_SWITCH_DEFER_MAX_MS = 300;
export const HEARTBEAT_INTERVAL_MS = 5000;
/**
 * 单次推进墙钟缺省上限（毫秒）。预算门只在出包点生效，超长窗口/低出包内容下
 * 解码会一路跑到客户端 900s 超时；墙钟门保证任何窗口跨度下调用都先于
 * TOOL_TIMEOUT_MS（900s，自管上限 860s）收敛：720s 门限 + 侧车宽限/打包
 * 余量 ≈ ≤760s，留出 ~100s 安全边距。
 */
export const DEFAULT_WALL_CLOCK_MS = 720_000;

export interface StreamRunOptions {
  ffmpegPath: string;
  /** 末帧探测与定点索引用的 ffprobe；缺省由 ffmpegPath 同目录派生。 */
  ffprobePath?: string | undefined;
  renderVisualId: boolean;
  /** 流式窗口长度（defaultStreamWindowMs）。 */
  windowMs: number;
  /** 窗口起点（intent.pts_window[0]）；缺省从会话游标续流。 */
  windowStartMs?: number | undefined;
  /** 流式工作副本上限（streamWorkMaxEdge，0 = 不限）。 */
  streamWorkMaxEdge: number;
  maxPackets: number;
  maxTokensBudget: number;
  /**
   * 单次推进墙钟上限（毫秒）；缺省 DEFAULT_WALL_CLOCK_MS。到点即停（stopReason
   * 'wall_clock'），已消费窗口按游标正常续接，不会重放已消费内容。
   */
  wallClockBudgetMs?: number | undefined;
  appliedIntentId: string;
  /** 当前视频已有历史包。packetIdStart 在整个会话内递增，不能用于判断。 */
  hasVideoPackets?: boolean;
  packetIdStart: number;
  globalIdStart: number;
  heartbeatSeqStart: number;
  /** 音频侧车 assistFocus 输入（语音岛；缺省关闭）。 */
  audioAssist?: { islands: Array<[number, number]>; speechRate: number | null } | undefined;
  signal?: AbortSignal | undefined;
}

export interface StreamTelemetry {
  decodeMs: number;
  perceiveMs: number;
  packMs: number;
  pathLatencyMs: number;
  framesDecoded: number;
  framesStepped: number;
  ptsRealign: number;
  /** 每次 ffmpeg 解码进程的 argv 快照（单遍解码断言：计数=1、单次 -ss）。 */
  ffmpegSpawns: string[][];
  /** 运行期间同一时刻持有的 672 擂台槽位数峰值（单槽位约束：≤2 = MOTION 1 + SETTLE 1）。 */
  arenaMaxHeld: number;
  window: [number, number];
  stopReason: 'budget_packets' | 'budget_tokens' | 'wall_clock' | 'end_of_window' | 'end_of_stream';
  ctrlParams: StreamBaselines;
  /** 500ms 节拍生效值轨迹（R1/R2/R3/R4 断言用）。 */
  ctrlTickLog: CtrlTickLogEntry[];
  /** assistFocus（语音停顿引导 F 定格）触发次数。 */
  audioAssistFires: number;
}

export interface StreamRunResult {
  packets: PacketArtifact[];
  hintLines: string[];
  heartbeats: Array<{ seq: number; ptsMs: number }>;
  telemetry: StreamTelemetry;
  nextCursor: StreamCursor;
  /** 本次运行实际消耗的序号终值（含本次）。 */
  counters: { packetSeq: number; globalUnitSeq: number; heartbeatSeq: number };
}

interface CapturedUnit {
  ptsMs: number;
  image: RgbImage;
  sourceCropBbox: [number, number, number, number];
}

interface MotionArenaEntry {
  ptsMs: number;
  rho: number;
  g: number;
  image: RgbImage;
  sourceCropBbox: [number, number, number, number];
}

interface RuntimeState {
  machine: SchmittMachine;
  clarity: ClarityState;
  lastStepPtsMs: number | null;
  pendingP: CapturedUnit[];
  motionArena: MotionArenaEntry | null;
  settleArena: (CapturedUnit & { g: number }) | null;
  pendingF: (CapturedUnit & { eventType: 'SETTLE' }) | null;
  fSwitchWaitDeadline: number | null;
  fSwitchImage: CapturedUnit | null;
  motionEnteredAtPtsMs: number | null;
  lastFEmittedPtsMs: number | null;
  lastHeartbeatPtsMs: number | null;
  /** 自上一张 F 以来的 Σd_t（assistFocus 判定输入；窗口内累计）。 */
  sumDtSinceF: number;
  /** 已触发过 assistFocus 的岛结束时刻（同岛只触发一次）。 */
  assistFiredIslandEnd: number | null;
  tokensUsed: number;
}

class StopIteration extends Error {
  constructor(
    public reason: 'budget_packets' | 'budget_tokens' | 'wall_clock',
  ) {
    super(reason);
  }
}

export async function runStreamPass(
  videoPath: string,
  probe: ProbeResult,
  sessionIntent: SessionIntent,
  cursor: StreamCursor,
  options: StreamRunOptions,
): Promise<StreamRunResult> {
  const baselines = baselinesFromIntent(sessionIntent.mode, sessionIntent.focus);
  const weights = blockWeights(sessionIntent.roiHint);

  const w0 = Math.min(options.windowStartMs ?? cursor.lastConsumedPtsMs, probe.lastPtsMs);
  const w1 = Math.min(w0 + options.windowMs, probe.lastPtsMs);
  const ctrl = new StreamController(baselines, w0, cursor.snapshot.ctrl);
  const packets: PacketArtifact[] = [];
  const hintLines: string[] = [];
  const heartbeats: Array<{ seq: number; ptsMs: number }> = [];
  const counters = {
    packetSeq: options.packetIdStart - 1,
    globalUnitSeq: options.globalIdStart - 1,
    heartbeatSeq: options.heartbeatSeqStart - 1,
  };

  // 流耗尽门：常规视频 w0 达到末帧 PTS 即流末；单帧视频（lastPtsMs=0）首访
  // 放行一次解码（w0 恒为 0，仅当游标已推进越过 0 才算已消费）。
  // 0.5ms 容差：lastPtsMs 是 Math.round 整数、cursor 是 float 标签（30fps
  // 末帧 19966.667 vs 整数 19967 差 <0.5ms），严格比较永不闩锁 → 每次续调
  // 重复 spawn ffprobe+ffmpeg 白跑尾窗、整数毫秒帧率下退化为持续空跑。
  if (w0 >= probe.lastPtsMs - 0.5 && (probe.lastPtsMs > 0 || cursor.lastConsumedPtsMs > 0)) {
    return {
      packets,
      hintLines,
      heartbeats,
      telemetry: emptyTelemetry(baselines, [w0, w1], 'end_of_stream'),
      nextCursor: cursor,
      counters,
    };
  }

  const rt = restoreRuntime(cursor);
  const perception = createPerceptionContext();
  const decodeStart = Date.now();
  let perceiveMs = 0;
  let packMs = 0;
  let framesDecoded = 0;
  let framesStepped = 0;
  let ptsRealign = 0;
  // 仅在当前视频尚未出图且窗口抵达片尾时，保留一张候选图。
  let cover: CapturedUnit | undefined;
  // 单帧仍沿用 timestamps_ms=[0] 的专用提示，避免重放。
  const reachesEnd = w1 >= probe.lastPtsMs - 0.5;
  const needCover = reachesEnd && probe.lastPtsMs > 0 && !options.hasVideoPackets &&
    cursor.lastEmittedPacketPtsMs === null;
  let stopReason: StreamTelemetry['stopReason'] = 'end_of_window';
  let lastPtsOfWindow: number | null = null;
  /** budget_* 停止帧的消费标记源（该帧已步进、效果已部分应用）。 */
  let lastArrivedStepPtsMs: number | null = null;
  const ffmpegSpawns: string[][] = [];
  let arenaMaxHeld = 0;
  let audioAssistFires = 0;

  /**
   * 发包：形态由可用单元数决定，调用方不必保证计数。
   *
   * 不变量（packCanvas 的硬约束）：FORM_1 = 4P+1F，FORM_2 = 4P，
   * FORM_3 = 1F，FORM_4 = 1~3P+1F。因此：
   * - 无 F 时只有 FORM_2 成立，必须恰好 4P；不足 4P 本包不成立，保留
   *   pendingP 等后续触发，否则会抛 “FORM_2 需要 4P” 让整次调用失败；
   * - 有 F 时 P 最多消费 4 张（多出的留在 pendingP，下一包继续）；
   * - SWITCH_STATIC 固定 FORM_3，只发 F、不消费 P（switch 效果已清空 pendingP）。
   */
  const emit = (trigger: TriggerPath, withF = true): void => {
    const t0 = performance.now();
    let fUnit: (CapturedUnit & { eventType: UnitInput['eventType'] }) | null = null;
    if (trigger === 'DETERMINISTIC' && cover) {
      fUnit = { ...cover, eventType: 'DETERMINISTIC' };
    } else if (trigger === 'SETTLE' && rt.pendingF) fUnit = rt.pendingF;
    else if (trigger === 'PEAK_FULL' && withF && rt.motionArena) {
      fUnit = {
        ptsMs: rt.motionArena.ptsMs,
        image: rt.motionArena.image,
        sourceCropBbox: rt.motionArena.sourceCropBbox,
        eventType: 'MOTION',
      };
    } else if (trigger === 'PEAK_TIMEOUT' && (rt.motionArena ?? rt.settleArena)) {
      // 兜底 F 允许来自上一段 SETTLE 观察窗（settle_cancel 保留）；
      // eventType 按真实来源标注，不冒充运动段定格。
      const fromMotion = rt.motionArena !== null;
      const src = rt.motionArena ?? rt.settleArena!;
      fUnit = {
        ptsMs: src.ptsMs,
        image: src.image,
        sourceCropBbox: src.sourceCropBbox,
        eventType: fromMotion ? 'MOTION' : 'SETTLE',
      };
    } else if (trigger === 'SWITCH_STATIC' && rt.fSwitchImage) {
      fUnit = { ...rt.fSwitchImage, eventType: 'SWITCH_STATIC' };
    }

    const pCount =
      trigger === 'SWITCH_STATIC' || trigger === 'DETERMINISTIC'
        ? 0
        : fUnit
          ? Math.min(rt.pendingP.length, 4)
          : rt.pendingP.length >= 4
            ? 4
            : 0;
    // 无 F 且不足 4P：本包不成立。不清理任何待发/擂台状态，等下一次触发。
    if (pCount === 0 && !fUnit) return;

    // 形态由 pCount 与 fUnit 唯一决定（此刻 units 尚未构建，长度即 pCount）。
    let form: 'FORM_1_STANDARD_STRIP' | 'FORM_2_COMPACT_4P' | 'FORM_3_COMPACT_1F' | 'FORM_4_PARTIAL_STRIP';
    if (trigger === 'SWITCH_STATIC') form = 'FORM_3_COMPACT_1F';
    else if (!fUnit) form = 'FORM_2_COMPACT_4P';
    else if (pCount >= 4) form = 'FORM_1_STANDARD_STRIP';
    else if (pCount >= 1) form = 'FORM_4_PARTIAL_STRIP';
    else form = 'FORM_3_COMPACT_1F';
    // 预算/包数前置门（与确定性通道同语义，规格《五》§1.3）：即将超限的包
    // 不组包、不消耗全局序号、不清空待发单元，直接以 budget_* 停止本次推进。
    // 后置门在包已计入 tokensUsed 后才停止，超预算单包还要靠 precheck 截断序
    // 静默丢弃（先发后弃）；前置门保证本通道产出的每个包都在预算内。
    const cost = form === 'FORM_1_STANDARD_STRIP' || form === 'FORM_4_PARTIAL_STRIP' ? 530 : 274;
    if (packets.length >= options.maxPackets) throw new StopIteration('budget_packets');
    if (rt.tokensUsed + cost > options.maxTokensBudget) throw new StopIteration('budget_tokens');

    const units: UnitInput[] = [];
    for (const p of rt.pendingP.splice(0, pCount)) {
      counters.globalUnitSeq++;
      units.push({
        globalId: counters.globalUnitSeq,
        ptsMs: p.ptsMs,
        scale: '1x1_P',
        eventType: 'MOTION',
        image: p.image,
        sourceCropBbox: p.sourceCropBbox,
      });
    }

    if (fUnit) {
      counters.globalUnitSeq++;
      units.push({
        globalId: counters.globalUnitSeq,
        ptsMs: fUnit.ptsMs,
        scale: '2x2_F',
        eventType: fUnit.eventType,
        image: fUnit.image,
        sourceCropBbox: fUnit.sourceCropBbox,
      });
    }

      if (trigger === 'SETTLE') rt.pendingF = null;
      if (trigger === 'PEAK_FULL' && withF) rt.motionArena = null;
      if (trigger === 'PEAK_TIMEOUT') {
        rt.motionArena = null;
        rt.settleArena = null;
      }
      if (trigger === 'SWITCH_STATIC') rt.fSwitchImage = null;

      counters.packetSeq++;
      const artifact = packCanvas(form, units, {
        packetId: counters.packetSeq,
        appliedIntentId: options.appliedIntentId,
        appliedCtrlId: ctrl.activeCtrlIds(),
        renderVisualId: options.renderVisualId,
        triggerPath: trigger,
      });
      packets.push(artifact);
      // 首个正常包产生后，候选图不再需要占用内存。
      cover = undefined;
      const hint = timelineHintLine(artifact.packet, sessionIntent.roiHint ?? null);
      hintLines.push(trigger === 'DETERMINISTIC'
        ? hint + ' [Fallback sample: no event packet. Use timestamps to verify motion.]'
        : hint);
      if (fUnit) {
        rt.lastFEmittedPtsMs = fUnit.ptsMs;
        rt.sumDtSinceF = 0;
      }
      rt.tokensUsed += cost;
      packMs += performance.now() - t0;
    };

  const capture = (frame: RgbImage, ptsMs: number, slot: 'P' | 'F', dLocal: number, topK: number[]): CapturedUnit => {
    let roi: RoiHint | null = sessionIntent.roiHint ?? null;
    const fullFrame = sessionIntent.fullFrame;
    if (!roi && !fullFrame && dLocal > 0 && topK.length > 0) {
      // 运动极值块簇质心 → 1:1 正方形视窗（契约 4）
      let cx = 0;
      let cy = 0;
      for (const k of topK) {
        const p = blockGridPos(k);
        cx += (p.col + 0.5) / 8;
        cy += (p.row + 0.5) / 4;
      }
      cx /= topK.length;
      cy /= topK.length;
      const side = Math.min(frame.width, frame.height) / Math.max(frame.width, frame.height);
      roi = { x: clamp01(cx - side / 2), y: clamp01(cy - side / 2), w: side, h: side };
    }
    const plan = planViewport({
      displayWidth: frame.width,
      displayHeight: frame.height,
      roi: roi ?? undefined,
      fullFrame,
      slot,
    });
    // sourceCropBbox 回映射到源视频显示坐标系（工作副本等比缩放）
    const sx = probe.displayWidth / frame.width;
    const sy = probe.displayHeight / frame.height;
    const [x, y, w, h] = plan.sourceCropBbox;
    return {
      image: applyViewport(frame, plan, slot),
      ptsMs,
      sourceCropBbox: [Math.round(x * sx), Math.round(y * sy), Math.round(w * sx), Math.round(h * sy)],
    };
  };

  try {
    const result = await decodeRangeStreaming(
      videoPath,
      w0,
      w1,
      {
        ffmpegPath: options.ffmpegPath,
        ffprobePath: options.ffprobePath,
        displayWidth: probe.displayWidth,
        displayHeight: probe.displayHeight,
        workMaxEdge: options.streamWorkMaxEdge,
        videoStreamIndex: probe.videoStreamIndex,
        onFfmpegSpawn: (argv) => ffmpegSpawns.push(argv.slice()),
        signal: options.signal,
      },
      (frame, ptsMs) => {
        framesDecoded++;
        // 墙钟逃逸门：预算门只在出包点生效，超长窗口/低出包内容下解码会一路
        // 跑到客户端超时；到点即停，已消费窗口按游标正常续接（不重放）。
        if (Date.now() - decodeStart >= (options.wallClockBudgetMs ?? DEFAULT_WALL_CLOCK_MS)) {
          throw new StopIteration('wall_clock');
        }
        // 封面依据解码时间选取。两帧的 60fps 片段只有首帧会进入感知。
        if (needCover && !cover && packets.length === 0 && ptsMs >= (w0 + w1) / 2) {
          cover = capture(frame, ptsMs, 'F', 0, []);
        }
        // 感知步长只限制分析频率。已解码的末帧仍要推进游标，否则续读会重解尾帧。
        if (rt.lastStepPtsMs !== null && ptsMs - rt.lastStepPtsMs < STEP_MS) {
          if (ptsMs >= probe.lastPtsMs - 0.5) lastPtsOfWindow = ptsMs;
          return;
        }
        framesStepped++;
        // budget_* 停止帧的消费标记源（catch 中标记 lastPtsOfWindow 用）。
        lastArrivedStepPtsMs = ptsMs;
        const t0 = performance.now();
        const gray = toGray64x36(frame.width, frame.height, frame.data);
        const signal = perceiveFrame(perception, ptsMs, gray, weights, ctrl.live.HHighEff);
        const verdict = classifySceneChange(signal.switchCandidateBlocks, signal.histL1);

        const step = rt.machine.step(
          ptsMs,
          signal.d,
          {
            hHighEff: ctrl.live.HHighEff,
            tSettleEff: ctrl.live.TSettleEff,
            tMergeMs: T_MERGE_MS,
            switchStaticMs: SWITCH_STATIC_MS,
          },
          verdict,
        );

        const stepScale = rt.lastStepPtsMs === null ? 1 : (ptsMs - rt.lastStepPtsMs) / STEP_MS;
        rt.lastStepPtsMs = ptsMs;
        if (rt.lastHeartbeatPtsMs === null) rt.lastHeartbeatPtsMs = ptsMs;

        // 清晰度 EMA 与 ρ
        const rho = updateClarity(rt.clarity, signal.g);

        // ---- 状态机效果 ----
        for (const effect of step.effects) {
          switch (effect) {
            case 'switch': {
              // 原子步骤 1-5 在状态机内；采样器侧：清队列、废擂台、R4 直写、感知时序重置
              rt.pendingP.length = 0;
              rt.pendingF = null;
              rt.motionArena = null;
              rt.settleArena = null;
              ctrl.onSwitch(ptsMs);
              resetTemporalContext(perception);
              updateClarity(rt.clarity, signal.g, { resetWarmup: true });
              rt.fSwitchImage = null;
              if (isBlackOrBlownFrame(gray)) {
                rt.fSwitchWaitDeadline = ptsMs + F_SWITCH_DEFER_MAX_MS; // 黑场/过曝顺延
              } else {
                rt.fSwitchWaitDeadline = null;
                rt.fSwitchImage = capture(frame, ptsMs, 'F', signal.dLocal, signal.topK);
              }
              break;
            }
            case 'enter_motion': {
              rt.motionArena = null;
              // 合并确认窗内运动复发：已锁定的待发 F 保留，
              // 留待与新 P 簇合并发出（状态机 merge_emit 路径）；
              // R4 恢复路径①由 controller.onFrameStepped 的状态迁移检测完成
              rt.motionEnteredAtPtsMs = ptsMs;
              updateClarity(rt.clarity, signal.g, { resetWarmup: true });
              break;
            }
            case 'settle_enter':
              rt.settleArena = null;
              break;
            case 'settle_cancel':
              rt.motionEnteredAtPtsMs = ptsMs;
              break;
            case 'settle_lock': {
              // 锁定观察窗最清晰帧为待发 F。单槽位覆盖：尚未发出的 pendingF
              // 直接被更新的停稳帧替换（被覆盖者从未发包，无缓存条目需要清理）。
              const source = rt.settleArena;
              if (source) {
                rt.pendingF = {
                  ptsMs: source.ptsMs,
                  image: source.image,
                  sourceCropBbox: source.sourceCropBbox,
                  eventType: 'SETTLE',
                };
              }
              break;
            }
            case 'merge_emit':
              emit('SETTLE');
              break;
            case 'switch_static_emit':
              if (rt.fSwitchImage) {
                emit('SWITCH_STATIC');
                rt.machine.consumeFSwitchPending();
              }
              // F_switch 未捕获（黑场/过曝顺延中）：保留 pending 与兜底死线，
              // 由下方顺延捕获分支（非黑帧或 300ms 兜底）补获后发射。
              break;
            case 'switch_motion_void':
              rt.fSwitchImage = null;
              rt.fSwitchWaitDeadline = null;
              break;
            default:
              break;
          }
        }

        // ---- 自闭环节拍（500ms PTS；R3>R1>R2 求值 + 一阶平滑，R4 状态迁移恢复）----
        ctrl.onFrameStepped(ptsMs, signal.d, signal.rFlip, rt.machine.state);

        // ---- MOTION 段：位移积分采样 + PEAK 擂台 + 容量/超时边界 ----
        if (rt.machine.state === 'MOTION') {
          rt.machine.integratorA += ctrl.alphaFor(signal.alpha) * signal.d * stepScale;
          while (rt.machine.integratorA >= ctrl.live.SEff) {
            // 残差钳制（有意设计，勿改「真积分」）：d 随 Δt 线性缩放，stepScale
            // 的 ΔPTS/33.3 补偿在 d 线性域是二次加权——真积分语义会破坏
            // 用例6「24/60fps 同速运动 P 数一致（±1）」的规范契约（实测 86 vs
            // 28）。单捕获钳制是 fps 等效性的实现载体；大位移单帧欠采样是
            // 已知取舍（0.4.4 审计复核推翻其 OOM 主张：循环恒单次迭代）。
            rt.machine.integratorA = Math.min(
              rt.machine.integratorA - ctrl.live.SEff,
              ctrl.live.SEff - 1e-4,
            );
            rt.pendingP.push(capture(frame, ptsMs, 'P', signal.dLocal, signal.topK));
          }
          if (rt.clarity.warmupLeft <= 0 && beatsArena(rt.motionArena, rho)) {
            const f = capture(frame, ptsMs, 'F', signal.dLocal, signal.topK);
            rt.motionArena = {
              ptsMs,
              rho,
              g: signal.g,
              image: f.image,
              sourceCropBbox: f.sourceCropBbox,
            };
          }
          if (rt.pendingP.length >= 4) {
            const cooled =
              rt.lastFEmittedPtsMs === null ||
              ptsMs - rt.lastFEmittedPtsMs >= ctrl.live.TCoolEff;
            const withF = cooled && rt.clarity.warmupLeft <= 0 && rt.motionArena !== null;
            if (withF) emit('PEAK_FULL', true);
            else emit('PEAK_FULL', false); // 未满冷却/预热期 → 纯 4P（FORM_2）
          }
          if (
            rt.motionEnteredAtPtsMs !== null &&
            ptsMs - rt.motionEnteredAtPtsMs >= ctrl.live.tMaxMEff &&
            rt.pendingP.length >= 1 &&
            rt.pendingP.length <= 3
          ) {
            emit('PEAK_TIMEOUT');
            rt.motionEnteredAtPtsMs = ptsMs;
          }
        }

        // ---- SETTLE 段：观察窗最清晰帧跟踪 ----
        if (
          rt.machine.state === 'SETTLE' &&
          (rt.settleArena === null || signal.g > rt.settleArena.g)
        ) {
          rt.settleArena = { ...capture(frame, ptsMs, 'F', signal.dLocal, signal.topK), g: signal.g };
        }

        // ---- F_switch 黑场顺延捕获 ----
        if (
          rt.machine.fSwitchPending &&
          !rt.fSwitchImage &&
          rt.fSwitchWaitDeadline !== null &&
          !isBlackOrBlownFrame(gray)
        ) {
          rt.fSwitchImage = capture(frame, ptsMs, 'F', signal.dLocal, signal.topK);
          rt.fSwitchWaitDeadline = null;
          // 顺延捕获完成即发射（规格《三》case9：黑场后首个正常曝光帧）；
          // pending 同步消费，避免跨窗口残留。
          emit('SWITCH_STATIC');
          rt.machine.consumeFSwitchPending();
        } else if (
          rt.machine.fSwitchPending &&
          !rt.fSwitchImage &&
          rt.fSwitchWaitDeadline !== null &&
          ptsMs > rt.fSwitchWaitDeadline
        ) {
          // 300ms 兜底：即使帧仍为黑场也捕获发射（规格允许纯黑兜底帧）。
          rt.fSwitchImage = capture(frame, ptsMs, 'F', signal.dLocal, signal.topK);
          rt.fSwitchWaitDeadline = null;
          emit('SWITCH_STATIC');
          rt.machine.consumeFSwitchPending();
        }

        // ---- 长静止心跳（5s PTS，独立编号空间）----
        if (
          rt.machine.state === 'STATIC' &&
          rt.lastHeartbeatPtsMs !== null &&
          ptsMs - rt.lastHeartbeatPtsMs >= HEARTBEAT_INTERVAL_MS
        ) {
          counters.heartbeatSeq++;
          heartbeats.push({ seq: counters.heartbeatSeq, ptsMs });
          rt.lastHeartbeatPtsMs = ptsMs;
        }

        // ---- assistFocus：语音停顿引导 F 定格（软增强，不改状态机）----
        rt.sumDtSinceF += signal.d;
        if (options.audioAssist !== undefined && rt.machine.state === 'STATIC') {
          const islandEnd = assistFocusShouldFire(
            options.audioAssist,
            ptsMs,
            rt.machine.enteredAtPtsMs,
            rt.lastFEmittedPtsMs,
            rt.sumDtSinceF,
            rt.assistFiredIslandEnd,
          );
          if (islandEnd !== null && rt.pendingF === null) {
            rt.pendingF = {
              ...capture(frame, ptsMs, 'F', signal.dLocal, signal.topK),
              eventType: 'SETTLE',
            };
            emit('SETTLE');
            rt.assistFiredIslandEnd = islandEnd;
            audioAssistFires++;
          }
        }

        // 擂台单槽不变量观测：同一时刻持有的 672 槽位数（MOTION 擂台 + SETTLE 观察窗各 1）
        const arenaHeld = (rt.motionArena !== null ? 1 : 0) + (rt.settleArena !== null ? 1 : 0);
        if (arenaHeld > arenaMaxHeld) arenaMaxHeld = arenaHeld;
        perceiveMs += performance.now() - t0;
        lastPtsOfWindow = ptsMs;
      },
    );
    ptsRealign = result.realigned;
    if (cover && packets.length === 0) {
      emit('DETERMINISTIC');
    }
  } catch (error) {
    if (error instanceof StopIteration) {
      stopReason = error.reason;
      // budget_* 停止发生在帧效果处理中（积分已部分应用、捕获已入队）：
      // 不标记消费会让该帧在下一窗口以全新感知上下文重放（prevGray=null →
      // d=0 伪 settle 迁移；PEAK 路径则积分双计+捕获重复入队）。标记为已
      // 消费，残余运动能量留在积分器/待发队列中随下一窗口续接。
      // wall_clock 在步进前抛出，帧未消费，保持可重放。
      if (error.reason !== 'wall_clock' && lastArrivedStepPtsMs !== null) {
        lastPtsOfWindow = lastArrivedStepPtsMs;
      }
    } else {
      throw error;
    }
  }

  // 窗口末端已钳制到流末帧（lastPtsMs）且无预算提前停止 → 流已耗尽。
  // 与耗尽门同口径的 0.5ms 容差：浮点 w1 vs 整数 lastPtsMs 差 <0.5ms 时
  // 不严格比较会让「跑完整窗」伪装成 end_of_window（下一轮白跑）。
  if (stopReason === 'end_of_window' && reachesEnd) {
    stopReason = 'end_of_stream';
  }

  return {
    packets,
    hintLines,
    heartbeats,
    telemetry: {
      decodeMs: Date.now() - decodeStart,
      perceiveMs,
      packMs,
      pathLatencyMs: lastPtsOfWindow !== null ? lastPtsOfWindow - w0 : 0,
      framesDecoded,
      framesStepped,
      ptsRealign,
      ffmpegSpawns,
      arenaMaxHeld,
      window: [w0, w1],
      stopReason,
      ctrlParams: { ...ctrl.live },
      ctrlTickLog: ctrl.tickLog.slice(),
      audioAssistFires,
    },
    // 单帧视频（lastPtsMs=0）解码后游标 +1ms 越过虚拟流末：否则 0>=0 门会让
    // 后续每次调用重放同一帧（永不 end_of_stream）。
    nextCursor: buildCursor(
      rt,
      cursor,
      lastPtsOfWindow !== null
        ? lastPtsOfWindow + (probe.lastPtsMs === 0 ? 1 : 0)
        : w0,
      ctrl,
    ),
    counters,
  };
}

// ---------------------------------------------------------------------------
// 游标持久化
// ---------------------------------------------------------------------------

function restoreRuntime(cursor: StreamCursor): RuntimeState {
  const s = cursor.snapshot;
  const machine = new SchmittMachine({
    state: s.state,
    enteredAtPtsMs: s.enteredAtPtsMs,
    integratorA: s.integratorA,
    settleStartPtsMs: s.settleStartPtsMs,
    mergeStartPtsMs: s.mergeStartPtsMs ?? null,
    switchStaticSincePtsMs: s.switchStaticSincePtsMs ?? null,
    fSwitchPending: s.fSwitchPending ?? false,
  });
  return {
    machine,
    clarity: {
      gEma: s.gEma,
      warmupLeft: s.clarityWarmupLeft ?? s.emaWarmupLeft,
      rhoHistory: s.rhoHistory ?? [],
    },
    // 首访语义：cursor=0 时「上一步进 PTS」必须为 null 而非 0——0 是合法 PTS，
    // 用 0 当哨兵会让首个窗口的第一帧（pts=0）被步长门当成重复帧吞掉
    // （所有视频的第一帧从未被感知，单帧视频则完全无帧可看）。
    lastStepPtsMs: cursor.lastConsumedPtsMs > 0 ? cursor.lastConsumedPtsMs : null,
    pendingP: (cursor.pendingPUnits ?? []).map((p) => ({
      ptsMs: p.ptsMs,
      image: { width: 336, height: 336, data: p.image336 },
      sourceCropBbox: p.sourceCropBbox,
    })),
    // 擂台/pendingF 为 672 单槽位图像，不随游标持久化（跨窗口边界可能丢擂台、
    // 出无 F 的 FORM_2 包；取图像内存占用与快照体积的折中）。
    // sumDtSinceF 为标量，持久化以保 assistFocus 判定的跨窗口连续性。
    motionArena: null,
    settleArena: null,
    pendingF: null,
    // F_switch 顺延捕获兜底死线：跨窗口持久化——pending 与死线必须同存续，
    // 否则恢复后 pending=true 而分支要求 deadline!=null，顺延捕获永久哑火。
    fSwitchWaitDeadline: s.fSwitchWaitDeadlinePtsMs ?? null,
    fSwitchImage: null,
    motionEnteredAtPtsMs: s.motionEnteredAtPtsMs ?? null,
    lastFEmittedPtsMs: cursor.lastEmittedPacketPtsMs,
    lastHeartbeatPtsMs: s.lastHeartbeatPtsMs ?? null,
    sumDtSinceF: s.sumDtSinceFMs ?? 0,
    assistFiredIslandEnd: null,
    tokensUsed: 0,
  };
}

function buildCursor(rt: RuntimeState, cursor: StreamCursor, lastPts: number, ctrl: StreamController): StreamCursor {
  const snapshot: StateMachineSnapshot = {
    ...rt.machine.snapshot(),
    // 清晰度权威源在 ClarityState；覆盖机器副本字段
    gEma: rt.clarity.gEma,
    emaWarmupLeft: rt.clarity.warmupLeft,
    clarityWarmupLeft: rt.clarity.warmupLeft,
    rhoHistory: rt.clarity.rhoHistory.slice(-3),
    motionEnteredAtPtsMs: rt.motionEnteredAtPtsMs,
    lastHeartbeatPtsMs: rt.lastHeartbeatPtsMs,
    sumDtSinceFMs: rt.sumDtSinceF,
    // F_switch 顺延兜底死线跨窗口续接（与 fSwitchPending 同存续）
    fSwitchWaitDeadlinePtsMs: rt.fSwitchWaitDeadline,
    ctrl: ctrl.snapshot(),
  };
  const pendingPUnits: PendingPUnit[] = rt.pendingP.map((p) => ({
    ptsMs: p.ptsMs,
    image336: p.image.data,
    sourceCropBbox: p.sourceCropBbox,
  }));
  return {
    ...cursor,
    lastConsumedPtsMs: lastPts,
    lastEmittedPacketPtsMs: rt.lastFEmittedPtsMs,
    snapshot,
    pendingPUnits,
  };
}

function emptyTelemetry(
  baselines: StreamBaselines,
  window: [number, number],
  stopReason: StreamTelemetry['stopReason'],
): StreamTelemetry {
  return {
    decodeMs: 0,
    perceiveMs: 0,
    packMs: 0,
    pathLatencyMs: 0,
    framesDecoded: 0,
    framesStepped: 0,
    ptsRealign: 0,
    ffmpegSpawns: [],
    arenaMaxHeld: 0,
    window,
    stopReason,
    ctrlParams: baselines,
    ctrlTickLog: [],
    audioAssistFires: 0,
  };
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}
