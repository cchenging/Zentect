// 输入框氛围粒子：从「粒子物理引擎 · 氛围实验室」参考页移植的 5 种场景
// 只保留粒子 / 剪影视觉，去除整屏背景、指针交互、密度与场景切换等 UI
import React, { useEffect, useRef } from 'react';

export type ComposerParticleScene = 'dandelion' | 'stardust' | 'dust' | 'snow' | 'firefly' | 'none';

interface ComposerParticlesProps {
  scene: ComposerParticleScene;
  /** 强度倍数：0.6 / 1 / 1.5 */
  level?: number;
  /** 为 true 时暂停动画（首页输入框聚焦时） */
  paused?: boolean;
  className?: string;
}

type SceneKey = Exclude<ComposerParticleScene, 'none'>;

// 参考页默认气流档位「微风」，这里固定不变
const WIND_MULT = 1;
// 输入框区域小，整体运动速度降到参考页的一半，避免“动得太快”
const MOTION_SPEED = 0.5;
const DPR_LIMIT = 2;
const SEGMENTS = 64;

interface Sprites {
  dandelionSeed: HTMLCanvasElement;
  snowCrystal: HTMLCanvasElement;
  bokeh: HTMLCanvasElement;
  fireflyGlow: HTMLCanvasElement;
}

interface SimCtx {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  time: number;
  dt: number;
  level: number;
  sprites: Sprites;
}

interface SceneSim {
  init(sim: SimCtx): void;
  update(sim: SimCtx): void;
  draw(sim: SimCtx): void;
  /** 尺寸变化时重建场景专属的静态结构（积雪地形 / 芦苇丛） */
  resize?(sim: SimCtx): void;
}

// 粒子数量随强度温和缩放，默认 level = 1 与参考页一致
const particleCount = (base: number, level: number): number => Math.max(1, Math.round(base * level));

// =========================================================================
// 离屏 Sprite 预渲染（保证每帧零实时模糊开销）
// =========================================================================
function createSpriteCanvas(size: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建粒子 Sprite 画布');
  return { canvas, ctx };
}

function buildSprites(): Sprites {
  // 1. 蒲公英冠毛种子 Sprite (128x128)
  const dandelion = createSpriteCanvas(128);
  const dg = dandelion.ctx;
  dg.translate(64, 78);

  const dGlow = dg.createRadialGradient(0, -34, 2, 0, -34, 42);
  dGlow.addColorStop(0, 'rgba(255, 250, 235, 0.55)');
  dGlow.addColorStop(0.55, 'rgba(253, 230, 138, 0.16)');
  dGlow.addColorStop(1, 'rgba(253, 230, 138, 0)');
  dg.fillStyle = dGlow;
  dg.beginPath();
  dg.arc(0, -34, 42, 0, Math.PI * 2);
  dg.fill();

  // 冠毛放射细丝（15 根丝线）
  dg.lineCap = 'round';
  for (let i = -7; i <= 7; i++) {
    const angle = (i / 7) * 1.18 - Math.PI / 2;
    const len = 30 + (1 - Math.abs(i) / 8) * 12;
    const ex = Math.cos(angle) * len;
    const ey = -24 + Math.sin(angle) * len;

    dg.strokeStyle = i % 2 === 0 ? 'rgba(255, 251, 240, 0.88)' : 'rgba(253, 230, 138, 0.65)';
    dg.lineWidth = i === 0 ? 1.3 : 0.95;
    dg.beginPath();
    dg.moveTo(0, -24);
    dg.quadraticCurveTo(ex * 0.45, -24 + (ey + 24) * 0.65, ex, ey);
    dg.stroke();

    // 丝尖微光点
    dg.fillStyle = 'rgba(255, 255, 255, 0.85)';
    dg.beginPath();
    dg.arc(ex, ey, 0.85, 0, Math.PI * 2);
    dg.fill();
  }

  // 纤细果柄
  dg.strokeStyle = 'rgba(254, 243, 199, 0.85)';
  dg.lineWidth = 1.2;
  dg.beginPath();
  dg.moveTo(0, -24);
  dg.lineTo(0, 6);
  dg.stroke();

  // 底部瘦果内核（暖琥珀金）
  dg.fillStyle = '#d97706';
  dg.beginPath();
  dg.ellipse(0, 10, 2.2, 5.2, 0, 0, Math.PI * 2);
  dg.fill();
  dg.fillStyle = '#fef3c7';
  dg.beginPath();
  dg.arc(0, 7, 1.2, 0, Math.PI * 2);
  dg.fill();

  // 2. 雪花六角冰晶 Sprite (128x128)
  const snow = createSpriteCanvas(128);
  const sg = snow.ctx;
  sg.translate(64, 64);

  const sGlow = sg.createRadialGradient(0, 0, 4, 0, 0, 58);
  sGlow.addColorStop(0, 'rgba(240, 249, 255, 0.92)');
  sGlow.addColorStop(0.38, 'rgba(186, 230, 253, 0.32)');
  sGlow.addColorStop(1, 'rgba(186, 230, 253, 0)');
  sg.fillStyle = sGlow;
  sg.beginPath();
  sg.arc(0, 0, 58, 0, Math.PI * 2);
  sg.fill();

  sg.strokeStyle = 'rgba(255, 255, 255, 0.95)';
  sg.lineCap = 'round';
  for (let i = 0; i < 6; i++) {
    sg.save();
    sg.rotate((Math.PI / 3) * i);
    sg.lineWidth = 2.1;
    sg.beginPath();
    sg.moveTo(0, 0);
    sg.lineTo(0, -44);
    sg.stroke();

    sg.lineWidth = 1.5;
    sg.beginPath();
    sg.moveTo(0, -18);
    sg.lineTo(-10, -27);
    sg.moveTo(0, -18);
    sg.lineTo(10, -27);
    sg.moveTo(0, -31);
    sg.lineTo(-8, -38);
    sg.moveTo(0, -31);
    sg.lineTo(8, -38);
    sg.stroke();
    sg.restore();
  }

  // 3. 通用柔和散景光斑 Sprite (96x96)
  const bokeh = createSpriteCanvas(96);
  const bg = bokeh.ctx;
  const bGrad = bg.createRadialGradient(48, 48, 1, 48, 48, 46);
  bGrad.addColorStop(0, 'rgba(255, 255, 255, 0.95)');
  bGrad.addColorStop(0.42, 'rgba(255, 255, 255, 0.45)');
  bGrad.addColorStop(0.75, 'rgba(255, 255, 255, 0.12)');
  bGrad.addColorStop(1, 'rgba(255, 255, 255, 0)');
  bg.fillStyle = bGrad;
  bg.beginPath();
  bg.arc(48, 48, 46, 0, Math.PI * 2);
  bg.fill();

  // 4. 萤火虫黄绿生物发光光晕 Sprite (128x128)
  const firefly = createSpriteCanvas(128);
  const fg = firefly.ctx;
  const fGrad = fg.createRadialGradient(64, 64, 2, 64, 64, 62);
  fGrad.addColorStop(0, 'rgba(255, 255, 235, 1)');
  fGrad.addColorStop(0.16, 'rgba(212, 255, 77, 0.85)');
  fGrad.addColorStop(0.45, 'rgba(255, 184, 51, 0.28)');
  fGrad.addColorStop(1, 'rgba(212, 255, 77, 0)');
  fg.fillStyle = fGrad;
  fg.beginPath();
  fg.arc(64, 64, 62, 0, Math.PI * 2);
  fg.fill();

  return {
    dandelionSeed: dandelion.canvas,
    snowCrystal: snow.canvas,
    bokeh: bokeh.canvas,
    fireflyGlow: firefly.canvas
  };
}

// =========================================================================
// 场景 1：蒲公英（暮色涡流中的冠毛种子）
// =========================================================================
interface DandelionSeed {
  x: number;
  y: number;
  vx: number;
  vy: number;
  depth: number;
  angle: number;
  phase: number;
  alpha: number;
}

function createDandelionScene(): SceneSim {
  let seeds: DandelionSeed[] = [];
  let headSway = 0;
  let headBendVel = 0;
  let spawnTimer = 0;

  const getHeadPos = (sim: SimCtx) => {
    const baseX = Math.max(110, sim.width * 0.16);
    const baseY = sim.height;
    const stemH = Math.min(240, sim.height * 0.3);
    const tipX = baseX + Math.sin(headSway) * 32;
    const tipY = baseY - stemH + Math.abs(Math.sin(headSway)) * 8;
    return { baseX, baseY, tipX, tipY };
  };

  const createSeed = (sim: SimCtx, randomPos = false, originX: number | null = null, originY: number | null = null): DandelionSeed => {
    const head = getHeadPos(sim);
    const depth = 0.45 + Math.random() * 0.85; // 景深缩放
    return {
      x: randomPos ? Math.random() * sim.width : (originX ?? head.tipX + (Math.random() - 0.5) * 26),
      y: randomPos ? Math.random() * sim.height : (originY ?? head.tipY + (Math.random() - 0.5) * 26),
      vx: (0.4 + Math.random() * 0.8) * (originX !== null ? 2.2 : 1),
      vy: -0.3 - Math.random() * 0.6,
      depth,
      angle: (Math.random() - 0.5) * 0.6,
      phase: Math.random() * Math.PI * 2,
      alpha: 0.42 + depth * 0.42
    };
  };

  return {
    init(sim) {
      const count = particleCount(135, sim.level);
      seeds = [];
      for (let i = 0; i < count; i++) seeds.push(createSeed(sim, true));
    },

    update(sim) {
      const t = sim.time;

      // 弹簧阻尼摆动花茎
      const targetSway = Math.sin(t * 1.1) * 0.18 * WIND_MULT + 0.12 * WIND_MULT;
      headBendVel += (targetSway - headSway) * 0.04;
      headBendVel *= 0.9;
      headSway += headBendVel;

      // 花冠定期自然脱落新种子
      spawnTimer += sim.dt * WIND_MULT;
      if (spawnTimer > 0.55) {
        spawnTimer = 0;
        const targetCount = particleCount(135, sim.level);
        if (seeds.length < targetCount + 25) {
          seeds.push(createSeed(sim));
        }
      }

      const head = getHeadPos(sim);
      for (let i = 0; i < seeds.length; i++) {
        const s = seeds[i];
        // 多频 Curl/正弦风场 + 浮力上升气流
        const curlX = (Math.sin(t * 0.65 + s.y * 0.004 + s.phase) * 0.75 + 0.85) * WIND_MULT * s.depth;
        const curlY = (Math.cos(t * 0.85 + s.x * 0.004 + s.phase) * 0.55 - 0.18) * s.depth;

        s.vx += (curlX - s.vx) * 0.045;
        s.vy += (curlY - s.vy) * 0.045;

        s.x += s.vx * sim.dt * 60;
        s.y += s.vy * sim.dt * 60;

        // 冠毛伞随水平速度自然倾斜，并伴随轻柔摆动
        const targetAngle = Math.max(-0.85, Math.min(0.85, s.vx * 0.18)) + Math.sin(t * 2.1 + s.phase) * 0.14;
        s.angle += (targetAngle - s.angle) * 0.08;

        // 越界循环或从花冠重生
        if (s.x > sim.width + 80 || s.y < -90 || s.y > sim.height + 80 || s.x < -90) {
          const useHead = Math.random() < 0.35;
          Object.assign(s, createSeed(sim, false, useHead ? head.tipX : -40, useHead ? head.tipY : Math.random() * sim.height));
        }
      }
    },

    draw(sim) {
      const { ctx } = sim;

      // 底部蒲公英花茎与残余绒球剪影
      const head = getHeadPos(sim);
      ctx.save();
      ctx.strokeStyle = 'rgba(24, 22, 28, 0.92)';
      ctx.lineWidth = 3.2;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(head.baseX, head.baseY);
      ctx.quadraticCurveTo(head.baseX, (head.baseY + head.tipY) * 0.52, head.tipX, head.tipY);
      ctx.stroke();

      // 花托与未吹散的绒毛冠球
      const puffGrad = ctx.createRadialGradient(head.tipX, head.tipY, 2, head.tipX, head.tipY, 34);
      puffGrad.addColorStop(0, 'rgba(254, 243, 199, 0.72)');
      puffGrad.addColorStop(0.45, 'rgba(253, 230, 138, 0.24)');
      puffGrad.addColorStop(1, 'rgba(253, 230, 138, 0)');
      ctx.fillStyle = puffGrad;
      ctx.beginPath();
      ctx.arc(head.tipX, head.tipY, 34, 0, Math.PI * 2);
      ctx.fill();

      // 花冠放射微丝剪影
      ctx.strokeStyle = 'rgba(254, 243, 199, 0.35)';
      ctx.lineWidth = 0.9;
      for (let a = 0; a < Math.PI * 2; a += Math.PI / 14) {
        const r = 16 + Math.sin(a * 5 + sim.time) * 3;
        ctx.beginPath();
        ctx.moveTo(head.tipX, head.tipY);
        ctx.lineTo(head.tipX + Math.cos(a + headSway) * r, head.tipY + Math.sin(a + headSway) * r);
        ctx.stroke();
      }
      ctx.fillStyle = '#1c1917';
      ctx.beginPath();
      ctx.arc(head.tipX, head.tipY, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // 飘飞的蒲公英种子
      for (let i = 0; i < seeds.length; i++) {
        const s = seeds[i];
        ctx.save();
        ctx.globalAlpha = s.alpha;
        ctx.translate(s.x, s.y);
        ctx.rotate(s.angle);
        const size = 44 * s.depth;
        ctx.drawImage(sim.sprites.dandelionSeed, -size * 0.5, -size * 0.6, size, size);
        ctx.restore();
      }
    }
  };
}

// =========================================================================
// 场景 2：星空（多层景深星辰 + 流星）
// =========================================================================
interface Star {
  x: number;
  y: number;
  baseX: number;
  baseY: number;
  vx: number;
  vy: number;
  layer: number;
  radius: number;
  color: string;
  twinkleFreq: number;
  twinklePhase: number;
  hasSpikes: boolean;
}

interface Meteor {
  x: number;
  y: number;
  vx: number;
  vy: number;
  length: number;
  life: number;
  decay: number;
  hue: string;
}

function createStarryScene(): SceneSim {
  let stars: Star[] = [];
  let meteors: Meteor[] = [];
  let meteorTimer = 0;

  const spawnMeteor = (sim: SimCtx) => {
    const startX = Math.random() * sim.width * 1.1;
    const startY = -30;
    const angle = Math.PI * 0.18 + Math.random() * 0.14;
    const speed = 15 + Math.random() * 10;
    meteors.push({
      x: startX,
      y: startY,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      length: 130 + Math.random() * 110,
      life: 1.0,
      decay: 0.014 + Math.random() * 0.008,
      hue: Math.random() > 0.35 ? '186, 230, 253' : '254, 240, 138'
    });
  };

  return {
    init(sim) {
      const count = particleCount(280, sim.level);
      const spectralColors = ['#ffffff', '#dbeafe', '#bfdbfe', '#fef3c7', '#fde68a', '#e0e7ff'];
      stars = [];
      for (let i = 0; i < count; i++) {
        const layer = Math.random() < 0.6 ? 0 : Math.random() < 0.8 ? 1 : 2;
        const radius =
          layer === 0 ? 0.6 + Math.random() * 0.7 : layer === 1 ? 1.1 + Math.random() * 1.1 : 1.9 + Math.random() * 1.4;
        const x = Math.random() * sim.width;
        const y = Math.random() * sim.height;
        stars.push({
          x,
          y,
          baseX: x,
          baseY: y,
          vx: 0,
          vy: 0,
          layer,
          radius,
          color: spectralColors[Math.floor(Math.random() * spectralColors.length)],
          twinkleFreq: 1.2 + Math.random() * 2.8,
          twinklePhase: Math.random() * Math.PI * 2,
          hasSpikes: layer === 2 && Math.random() > 0.35
        });
      }
      meteors = [];
      meteorTimer = 0;
    },

    update(sim) {
      const driftSpeed = 0.08 * WIND_MULT;
      for (let i = 0; i < stars.length; i++) {
        const s = stars[i];
        const parallax = (s.layer + 1) * 0.35;
        s.baseX -= driftSpeed * parallax * sim.dt * 60;
        if (s.baseX < -20) {
          s.baseX = sim.width + 20;
          s.x = s.baseX;
        }

        // 弹性回归基准天球位置
        s.vx += (s.baseX - s.x) * 0.04;
        s.vy += (s.baseY - s.y) * 0.04;
        s.vx *= 0.86;
        s.vy *= 0.86;

        s.x += s.vx * sim.dt * 60;
        s.y += s.vy * sim.dt * 60;
      }

      // 周期性自然流星
      meteorTimer += sim.dt * (0.6 + WIND_MULT * 0.5);
      if (meteorTimer > 2.4) {
        meteorTimer = 0;
        spawnMeteor(sim);
      }

      for (let i = meteors.length - 1; i >= 0; i--) {
        const m = meteors[i];
        m.x += m.vx * sim.dt * 60;
        m.y += m.vy * sim.dt * 60;
        m.life -= m.decay * sim.dt * 60;
        if (m.life <= 0 || m.x > sim.width + 250 || m.y > sim.height + 250) {
          meteors.splice(i, 1);
        }
      }
    },

    draw(sim) {
      const { ctx } = sim;

      // 对角线体渲染银河星云尘埃带
      ctx.save();
      ctx.translate(sim.width * 0.5, sim.height * 0.5);
      ctx.rotate(-0.48);
      const milkyWay = ctx.createLinearGradient(0, -sim.height * 0.28, 0, sim.height * 0.28);
      milkyWay.addColorStop(0, 'rgba(99, 102, 241, 0)');
      milkyWay.addColorStop(0.35, 'rgba(79, 70, 229, 0.055)');
      milkyWay.addColorStop(0.5, 'rgba(147, 197, 253, 0.085)');
      milkyWay.addColorStop(0.65, 'rgba(129, 140, 248, 0.05)');
      milkyWay.addColorStop(1, 'rgba(99, 102, 241, 0)');
      ctx.fillStyle = milkyWay;
      ctx.fillRect(-sim.width, -sim.height * 0.3, sim.width * 2, sim.height * 0.6);
      ctx.restore();

      // 多层视差星辰与十字星芒
      for (let i = 0; i < stars.length; i++) {
        const s = stars[i];
        const twinkle = 0.55 + 0.45 * Math.sin(sim.time * s.twinkleFreq + s.twinklePhase);
        ctx.globalAlpha = twinkle * (s.layer === 0 ? 0.65 : 0.95);
        ctx.fillStyle = s.color;

        ctx.beginPath();
        ctx.arc(s.x, s.y, s.radius, 0, Math.PI * 2);
        ctx.fill();

        // 前景主星十字衍射星芒
        if (s.hasSpikes) {
          const spikeLen = s.radius * (3.2 + twinkle * 2.2);
          ctx.strokeStyle = s.color;
          ctx.lineWidth = 0.75;
          ctx.globalAlpha = twinkle * 0.45;
          ctx.beginPath();
          ctx.moveTo(s.x - spikeLen, s.y);
          ctx.lineTo(s.x + spikeLen, s.y);
          ctx.moveTo(s.x, s.y - spikeLen);
          ctx.lineTo(s.x, s.y + spikeLen);
          ctx.stroke();
        }
      }

      // 电离尾迹流星
      for (let i = 0; i < meteors.length; i++) {
        const m = meteors[i];
        const speed = Math.hypot(m.vx, m.vy);
        const tailX = m.x - (m.vx / speed) * m.length;
        const tailY = m.y - (m.vy / speed) * m.length;

        const grad = ctx.createLinearGradient(m.x, m.y, tailX, tailY);
        grad.addColorStop(0, `rgba(255, 255, 255, ${m.life})`);
        grad.addColorStop(0.25, `rgba(${m.hue}, ${m.life * 0.65})`);
        grad.addColorStop(1, `rgba(${m.hue}, 0)`);

        ctx.save();
        ctx.globalAlpha = 1;
        ctx.strokeStyle = grad;
        ctx.lineWidth = 2.0;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(m.x, m.y);
        ctx.lineTo(tailX, tailY);
        ctx.stroke();

        // 流星头部亮核
        ctx.fillStyle = `rgba(255, 255, 255, ${m.life})`;
        ctx.beginPath();
        ctx.arc(m.x, m.y, 2.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }
  };
}

// =========================================================================
// 场景 3：微尘（对角线丁达尔光束 + 布朗热运动）
// =========================================================================
interface DustMote {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  isBokeh: boolean;
  phase: number;
  brownianScale: number;
}

function createDustScene(): SceneSim {
  let motes: DustMote[] = [];

  // 粒子处于对角线丁达尔光束内的受光强度 [0, 1]
  const getBeamIllumination = (x: number, y: number, sim: SimCtx): number => {
    // 光束从左上角沿约 34 度角向右下投射
    const nx = x / Math.max(1, sim.width);
    const ny = y / Math.max(1, sim.height);
    const d1 = Math.abs(ny - 0.72 * nx - 0.06);
    const d2 = Math.abs(ny - 0.72 * nx + 0.16);
    const beam1 = Math.max(0, 1 - d1 / 0.22);
    const beam2 = Math.max(0, 1 - d2 / 0.14) * 0.75;
    const distanceFade = Math.max(0.15, 1 - (nx * 0.45 + ny * 0.45));
    return Math.min(1, Math.max(beam1, beam2) * distanceFade * 1.35);
  };

  return {
    init(sim) {
      const count = particleCount(240, sim.level);
      motes = [];
      for (let i = 0; i < count; i++) {
        const isBokeh = Math.random() < 0.16;
        motes.push({
          x: Math.random() * sim.width,
          y: Math.random() * sim.height,
          vx: (Math.random() - 0.5) * 0.3,
          vy: -0.08 - Math.random() * 0.22,
          radius: isBokeh ? 6 + Math.random() * 11 : 1.0 + Math.random() * 2.2,
          isBokeh,
          phase: Math.random() * Math.PI * 2,
          brownianScale: 0.4 + Math.random() * 0.8
        });
      }
    },

    update(sim) {
      const turb = WIND_MULT;
      const t = sim.time;

      for (let i = 0; i < motes.length; i++) {
        const m = motes[i];
        // 布朗热运动随机游走 + 缓慢热对流上升
        const brownianX = (Math.random() - 0.5) * 0.28 * m.brownianScale * (0.6 + turb * 0.5);
        const brownianY = (Math.random() - 0.5) * 0.28 * m.brownianScale * (0.6 + turb * 0.5);
        const thermalUpdraft = -0.14 * (0.7 + turb * 0.4);
        const driftX = Math.sin(t * 0.5 + m.phase) * 0.25 * turb;

        m.vx = m.vx * 0.94 + brownianX + driftX * 0.04;
        m.vy = m.vy * 0.94 + brownianY + thermalUpdraft * 0.04;

        m.x += m.vx * sim.dt * 60;
        m.y += m.vy * sim.dt * 60;

        if (m.x < -30) m.x = sim.width + 30;
        if (m.x > sim.width + 30) m.x = -30;
        if (m.y < -30) m.y = sim.height + 30;
        if (m.y > sim.height + 30) m.y = -30;
      }
    },

    draw(sim) {
      const { ctx } = sim;

      // 体积感对角线丁达尔光束（God Rays）
      ctx.save();
      ctx.globalCompositeOperation = 'screen';

      const rayGrad1 = ctx.createLinearGradient(0, 0, sim.width * 0.85, sim.height * 0.85);
      rayGrad1.addColorStop(0, 'rgba(254, 243, 199, 0.14)');
      rayGrad1.addColorStop(0.55, 'rgba(253, 224, 71, 0.045)');
      rayGrad1.addColorStop(1, 'rgba(253, 224, 71, 0)');

      ctx.fillStyle = rayGrad1;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(sim.width * 0.42, 0);
      ctx.lineTo(sim.width, sim.height * 0.56);
      ctx.lineTo(sim.width, sim.height * 0.96);
      ctx.lineTo(0, sim.height * 0.24);
      ctx.closePath();
      ctx.fill();

      // 次级窄光束增加层次
      const rayGrad2 = ctx.createLinearGradient(sim.width * 0.15, 0, sim.width * 0.95, sim.height * 0.7);
      rayGrad2.addColorStop(0, 'rgba(255, 251, 235, 0.10)');
      rayGrad2.addColorStop(1, 'rgba(255, 251, 235, 0)');
      ctx.fillStyle = rayGrad2;
      ctx.beginPath();
      ctx.moveTo(sim.width * 0.18, 0);
      ctx.lineTo(sim.width * 0.34, 0);
      ctx.lineTo(sim.width, sim.height * 0.44);
      ctx.lineTo(sim.width, sim.height * 0.58);
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      // 微尘颗粒：光柱内暖金闪烁，暗影区冷灰隐匿
      for (let i = 0; i < motes.length; i++) {
        const m = motes[i];
        const illum = getBeamIllumination(m.x, m.y, sim);
        const shimmer = 0.75 + 0.25 * Math.sin(sim.time * 2.4 + m.phase);

        if (m.isBokeh) {
          ctx.globalAlpha = (0.04 + illum * 0.26) * shimmer;
          const size = m.radius * 2.4;
          ctx.drawImage(sim.sprites.bokeh, m.x - size * 0.5, m.y - size * 0.5, size, size);
        } else {
          ctx.globalAlpha = (0.14 + illum * 0.78) * shimmer;
          ctx.fillStyle = illum > 0.32 ? '#fef08a' : '#94a3b8';
          ctx.beginPath();
          ctx.arc(m.x, m.y, m.radius * (0.85 + illum * 0.35), 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  };
}

// =========================================================================
// 场景 4：雪花（多景深六角冰晶 + 地面积雪）
// =========================================================================
type SnowLayer = 'far' | 'mid' | 'near';

interface SnowFlake {
  layer: SnowLayer;
  x: number;
  y: number;
  vx: number;
  vy: number;
  swayPhase: number;
  rotation: number;
  radius: number;
  speedY: number;
  swayAmp: number;
  alpha: number;
  windFactor: number;
  isCrystal?: boolean;
  rotSpeed?: number;
}

interface SnowMelt {
  x: number;
  y: number;
  r: number;
  life: number;
}

function createSnowScene(): SceneSim {
  let flakes: SnowFlake[] = [];
  let terrain: number[] = [];
  let melts: SnowMelt[] = [];

  const initTerrain = (sim: SimCtx) => {
    terrain = [];
    const baseH = Math.max(22, sim.height * 0.042);
    const p1 = Math.random() * Math.PI * 2;
    const p2 = Math.random() * Math.PI * 2;
    for (let i = 0; i <= SEGMENTS; i++) {
      const t = i / SEGMENTS;
      const hill = Math.sin(t * Math.PI * 2.2 + p1) * 13 + Math.cos(t * Math.PI * 4.5 + p2) * 5;
      terrain.push(Math.max(12, baseH + hill));
    }
  };

  const getGroundY = (x: number, sim: SimCtx): number => {
    const cx = Math.max(0, Math.min(sim.width, x));
    const ratio = (cx / sim.width) * SEGMENTS;
    const idx = Math.floor(ratio);
    const frac = ratio - idx;
    const h1 = terrain[idx] || 20;
    const h2 = terrain[Math.min(SEGMENTS, idx + 1)] || h1;
    return sim.height - (h1 + (h2 - h1) * frac);
  };

  const createFlake = (sim: SimCtx, layer: SnowLayer, randomY = false): SnowFlake => {
    const f: SnowFlake = {
      layer,
      x: Math.random() * (sim.width + 200) - 100,
      y: randomY ? Math.random() * sim.height : -20 - Math.random() * 60,
      vx: 0,
      vy: 0,
      swayPhase: Math.random() * Math.PI * 2,
      rotation: Math.random() * Math.PI * 2,
      radius: 1,
      speedY: 1,
      swayAmp: 0.3,
      alpha: 0.5,
      windFactor: 1
    };
    if (layer === 'far') {
      f.radius = 0.9 + Math.random() * 1.1;
      f.speedY = 0.45 + Math.random() * 0.45;
      f.swayAmp = 0.3;
      f.alpha = 0.3 + Math.random() * 0.25;
      f.windFactor = 0.5;
    } else if (layer === 'mid') {
      f.radius = 2.5 + Math.random() * 2.4;
      f.speedY = 1.0 + Math.random() * 0.8;
      f.swayAmp = 0.7;
      f.alpha = 0.6 + Math.random() * 0.3;
      f.windFactor = 0.95;
    } else {
      f.isCrystal = Math.random() > 0.38;
      f.radius = f.isCrystal ? 11 + Math.random() * 10 : 12 + Math.random() * 12;
      f.speedY = 1.55 + Math.random() * 1.0;
      f.swayAmp = 1.15;
      f.alpha = f.isCrystal ? 0.82 : 0.48;
      f.rotSpeed = (Math.random() - 0.5) * 0.025;
      f.windFactor = 1.35;
    }
    return f;
  };

  return {
    resize(sim) {
      initTerrain(sim);
    },

    init(sim) {
      if (terrain.length === 0) initTerrain(sim);
      const count = particleCount(280, sim.level);
      flakes = [];
      for (let i = 0; i < count; i++) {
        const r = Math.random();
        const layer: SnowLayer = r < 0.55 ? 'far' : r < 0.88 ? 'mid' : 'near';
        flakes.push(createFlake(sim, layer, true));
      }
      melts = [];
    },

    update(sim) {
      const t = sim.time;
      const windX = (0.35 + Math.sin(t * 0.45) * 0.55 + Math.cos(t * 1.2) * 0.25) * WIND_MULT;

      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        const targetVy = f.speedY * (0.85 + WIND_MULT * 0.22);
        const sway = Math.sin(t * 1.1 + f.swayPhase) * f.swayAmp;
        const targetVx = windX * f.windFactor + sway;

        f.vy += (targetVy - f.vy) * 0.08;
        f.vx += (targetVx - f.vx) * 0.06;

        f.x += f.vx * sim.dt * 60;
        f.y += f.vy * sim.dt * 60;
        if (f.rotSpeed) f.rotation += f.rotSpeed * sim.dt * 60;

        if (f.x < -100) f.x = sim.width + 100;
        if (f.x > sim.width + 100) f.x = -100;

        const groundY = getGroundY(f.x, sim);
        if (f.y >= groundY - f.radius * 0.3) {
          if (f.layer !== 'far' && f.x >= 0 && f.x <= sim.width) {
            if (melts.length < 75) {
              melts.push({ x: f.x, y: groundY - 1, r: f.layer === 'near' ? 5.5 : 3.2, life: 1.0 });
            }
            const idx = Math.round((f.x / sim.width) * SEGMENTS);
            const maxH = sim.height * 0.15;
            if (idx >= 0 && idx <= SEGMENTS && terrain[idx] < maxH) {
              const inc = f.layer === 'near' ? 0.04 : 0.015;
              terrain[idx] += inc;
              if (idx > 0) terrain[idx - 1] += inc * 0.45;
              if (idx < SEGMENTS) terrain[idx + 1] += inc * 0.45;
            }
          }
          Object.assign(f, createFlake(sim, f.layer, false));
        }
      }
    },

    draw(sim) {
      const { ctx } = sim;

      // 远景与中景雪花
      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        if (f.layer === 'near') continue;
        ctx.globalAlpha = f.alpha;
        if (f.layer === 'far') {
          ctx.fillStyle = '#cbd5e1';
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.radius, 0, Math.PI * 2);
          ctx.fill();
        } else {
          const s = f.radius * 2.5;
          ctx.drawImage(sim.sprites.bokeh, f.x - s * 0.5, f.y - s * 0.5, s, s);
        }
      }

      // 底部柔和积雪地平线与落地微光
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.moveTo(0, sim.height);
      const stepX = sim.width / SEGMENTS;
      ctx.lineTo(0, sim.height - terrain[0]);
      for (let i = 0; i < SEGMENTS; i++) {
        const x1 = i * stepX;
        const y1 = sim.height - terrain[i];
        const x2 = (i + 1) * stepX;
        const y2 = sim.height - terrain[i + 1];
        ctx.quadraticCurveTo(x1, y1, (x1 + x2) * 0.5, (y1 + y2) * 0.5);
      }
      ctx.lineTo(sim.width, sim.height - terrain[SEGMENTS]);
      ctx.lineTo(sim.width, sim.height);
      ctx.closePath();

      const maxH = Math.max(...terrain);
      const snowGrad = ctx.createLinearGradient(0, sim.height - maxH - 8, 0, sim.height);
      snowGrad.addColorStop(0, '#cbd5e1');
      snowGrad.addColorStop(0.32, '#64748b');
      snowGrad.addColorStop(1, '#1e293b');
      ctx.fillStyle = snowGrad;
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = 'rgba(224, 242, 254, 0.42)';
      ctx.stroke();

      // 落地微光消融
      for (let i = melts.length - 1; i >= 0; i--) {
        const m = melts[i];
        m.life -= 0.03;
        if (m.life <= 0) {
          melts.splice(i, 1);
          continue;
        }
        const grad = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, m.r * 1.5);
        grad.addColorStop(0, `rgba(224, 242, 254, ${m.life * 0.6})`);
        grad.addColorStop(1, 'rgba(186, 230, 253, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(m.x, m.y, m.r * 1.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      // 前景六角冰晶与景深大雪
      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        if (f.layer !== 'near') continue;
        ctx.save();
        ctx.globalAlpha = f.alpha;
        ctx.translate(f.x, f.y);
        ctx.rotate(f.rotation);
        const s = f.radius * 2.3;
        ctx.drawImage(f.isCrystal ? sim.sprites.snowCrystal : sim.sprites.bokeh, -s * 0.5, -s * 0.5, s, s);
        ctx.restore();
      }
    }
  };
}

// =========================================================================
// 场景 5：萤火虫（黄绿生物光晕 + 午夜芦苇剪影）
// =========================================================================
interface Firefly {
  x: number;
  y: number;
  vx: number;
  vy: number;
  wanderAngle: number;
  pulseFreq: number;
  pulsePhase: number;
  size: number;
}

interface Reed {
  x: number;
  height: number;
  lean: number;
  phase: number;
  width: number;
}

function createFireflyScene(): SceneSim {
  let flies: Firefly[] = [];
  let reeds: Reed[] = [];

  const initReeds = (sim: SimCtx) => {
    reeds = [];
    const reedCount = Math.floor(sim.width / 14);
    for (let i = 0; i < reedCount; i++) {
      reeds.push({
        x: (i / reedCount) * sim.width + (Math.random() - 0.5) * 12,
        // 参考页高度 45~160，输入框较矮时按容器收束，避免芦苇铺满整个输入区
        height: Math.max(12, Math.min(45 + Math.random() * 115, sim.height * 0.5)),
        lean: (Math.random() - 0.5) * 28,
        phase: Math.random() * Math.PI * 2,
        width: 1.5 + Math.random() * 2.2
      });
    }
  };

  return {
    resize(sim) {
      initReeds(sim);
    },

    init(sim) {
      if (reeds.length === 0) initReeds(sim);
      const count = particleCount(95, sim.level);
      flies = [];
      for (let i = 0; i < count; i++) {
        flies.push({
          x: Math.random() * sim.width,
          y: sim.height * (0.15 + Math.random() * 0.78),
          vx: (Math.random() - 0.5) * 0.8,
          vy: (Math.random() - 0.5) * 0.6,
          wanderAngle: Math.random() * Math.PI * 2,
          pulseFreq: 1.4 + Math.random() * 1.8,
          pulsePhase: Math.random() * Math.PI * 2,
          size: 16 + Math.random() * 18
        });
      }
    },

    update(sim) {
      const t = sim.time;

      for (let i = 0; i < flies.length; i++) {
        const f = flies[i];
        // 类 Perlin 有机漫游转向角
        f.wanderAngle += Math.sin(t * 1.3 + f.pulsePhase) * 0.08 + (Math.random() - 0.5) * 0.16;
        const speed = 0.55 + WIND_MULT * 0.28;
        const steerX = Math.cos(f.wanderAngle) * speed + Math.sin(t * 0.5) * 0.25 * WIND_MULT;
        const steerY = Math.sin(f.wanderAngle) * speed * 0.75;

        f.vx += (steerX - f.vx) * 0.035;
        f.vy += (steerY - f.vy) * 0.035;

        f.x += f.vx * sim.dt * 60;
        f.y += f.vy * sim.dt * 60;

        // 柔和屏幕边界回弹
        if (f.x < 20) {
          f.x = 20;
          f.vx = Math.abs(f.vx);
        }
        if (f.x > sim.width - 20) {
          f.x = sim.width - 20;
          f.vx = -Math.abs(f.vx);
        }
        if (f.y < 30) {
          f.y = 30;
          f.vy = Math.abs(f.vy);
        }
        if (f.y > sim.height - 25) {
          f.y = sim.height - 25;
          f.vy = -Math.abs(f.vy);
        }
      }
    },

    draw(sim) {
      const { ctx } = sim;

      // 生物发光萤火虫（Screen 混合模式增强通透光晕）
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      for (let i = 0; i < flies.length; i++) {
        const f = flies[i];
        // 呼吸式发光脉冲（0.18 ~ 1.0）
        const rawPulse = Math.sin(sim.time * f.pulseFreq + f.pulsePhase);
        const glow = 0.18 + Math.pow(Math.max(0, rawPulse), 1.6) * 0.82;
        const s = f.size * (0.75 + glow * 0.55);

        ctx.globalAlpha = glow;
        ctx.drawImage(sim.sprites.fireflyGlow, f.x - s * 0.5, f.y - s * 0.5, s, s);
      }
      ctx.restore();

      // 底部随风摇曳的远景芦苇/草叶剪影
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = '#04090A';
      ctx.fillStyle = '#04090A';
      for (let i = 0; i < reeds.length; i++) {
        const r = reeds[i];
        const sway = Math.sin(sim.time * 1.4 + r.phase) * (8 + WIND_MULT * 10);
        const tipX = r.x + r.lean + sway;
        const tipY = sim.height - r.height;

        ctx.lineWidth = r.width;
        ctx.beginPath();
        ctx.moveTo(r.x, sim.height);
        ctx.quadraticCurveTo(r.x + r.lean * 0.4, sim.height - r.height * 0.55, tipX, tipY);
        ctx.stroke();
      }
      ctx.restore();
    }
  };
}

const SCENE_FACTORIES: Record<SceneKey, () => SceneSim> = {
  dandelion: createDandelionScene,
  stardust: createStarryScene,
  dust: createDustScene,
  snow: createSnowScene,
  firefly: createFireflyScene
};

// =========================================================================
// 引擎：尺寸自适应 / RAF 主循环 / 暂停与 reduced-motion 处理
// =========================================================================
class ParticleEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly sprites: Sprites;
  private readonly level: number;
  private readonly reduced: boolean;
  private readonly ro: ResizeObserver;
  private readonly scene: SceneSim;

  private width = 0;
  private height = 0;
  private dpr = 1;
  private time = 2.4;
  private lastTime = 0;
  private raf = 0;
  private running = false;
  private paused = false;

  constructor(canvas: HTMLCanvasElement, sceneKey: SceneKey, level: number) {
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) throw new Error('无法获取粒子画布上下文');

    this.canvas = canvas;
    this.ctx = ctx;
    this.level = level;
    this.sprites = buildSprites();
    this.scene = SCENE_FACTORIES[sceneKey]();
    this.reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas);
    document.addEventListener('visibilitychange', this.handleVisibility);

    this.resize();
  }

  private sim(dt: number): SimCtx {
    return {
      ctx: this.ctx,
      width: this.width,
      height: this.height,
      time: this.time,
      dt,
      level: this.level,
      sprites: this.sprites
    };
  }

  private resize = (): void => {
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.round(rect.width);
    const h = Math.round(rect.height);
    if (w < 2 || h < 2) return;

    this.dpr = Math.min(window.devicePixelRatio || 1, DPR_LIMIT);
    this.width = w;
    this.height = h;

    this.canvas.width = Math.floor(w * this.dpr);
    this.canvas.height = Math.floor(h * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);

    // 尺寸变化后重建场景（积雪地形 / 芦苇丛随容器重排）
    const sim = this.sim(0);
    this.scene.resize?.(sim);
    this.scene.init(sim);
    this.renderFrame(false);
  };

  private handleVisibility = (): void => {
    if (document.hidden) {
      this.stop();
    } else {
      this.start();
    }
  };

  private loop = (timestamp: number): void => {
    if (!this.running) return;
    if (!this.lastTime) this.lastTime = timestamp;
    const dt = Math.min((timestamp - this.lastTime) / 1000, 0.05) * MOTION_SPEED;
    this.lastTime = timestamp;
    this.time += dt;
    this.renderFrame(true, dt);
    this.raf = requestAnimationFrame(this.loop);
  };

  private renderFrame(update: boolean, dt = 0): void {
    if (this.width < 2 || this.height < 2) return;
    const { ctx } = this;
    // 透明画布：每帧清空，不绘制任何整屏底色
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    const sim = this.sim(dt);
    if (update) this.scene.update(sim);
    this.scene.draw(sim);
  }

  start(): void {
    if (this.running || this.paused || this.reduced || document.hidden) return;
    this.running = true;
    this.lastTime = 0;
    this.raf = requestAnimationFrame(this.loop);
  }

  stop(): void {
    this.running = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.lastTime = 0;
  }

  setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.stop();
      // 暂停时定格当前画面
      this.renderFrame(false);
    } else {
      this.start();
    }
  }

  destroy(): void {
    this.stop();
    this.ro.disconnect();
    document.removeEventListener('visibilitychange', this.handleVisibility);
  }
}

export const ComposerParticles: React.FC<ComposerParticlesProps> = ({ scene, level = 1, paused = false, className }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const engineRef = useRef<ParticleEngine | null>(null);
  const pausedRef = useRef(paused);

  // 暂停状态独立同步，避免重建引擎丢失粒子状态
  useEffect(() => {
    pausedRef.current = paused;
    engineRef.current?.setPaused(paused);
  }, [paused]);

  useEffect(() => {
    if (scene === 'none') return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const engine = new ParticleEngine(canvas, scene, level);
    engineRef.current = engine;
    engine.setPaused(pausedRef.current);
    engine.start();

    return () => {
      engine.destroy();
      if (engineRef.current === engine) engineRef.current = null;
    };
  }, [scene, level]);

  if (scene === 'none') return null;

  return (
    <canvas
      ref={canvasRef}
      className={className}
      aria-hidden="true"
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        display: 'block',
        pointerEvents: 'none'
      }}
    />
  );
};
