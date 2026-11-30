// ============================================================================
// Occlusion.ts — 遮挡判定(v3 并集口径 + v4 侧向遮挡,纯逻辑实现)
//
// 命名表(2026-11-30 设计者裁定):
//   Occlusion   —— 游戏规则中「拾取遮挡」的总概念(本模块与索引名,不作字段名)
//   lateral     —— 同层横向邻接(顶面贴着); lateralBlock  —— 其引申的横向阻拦
//   cover       —— 跨层纵向邻接(顶面覆盖); coverBlock   —— 其引申的纵向阻拦
//   coverBlock 的两向数据在 OcclusionIndex:coverBlocking(我阻拦)/ coverBlockedBy(阻拦我)
//   口径原则:cover 只记上下层级覆盖,横向遮挡单列(不混入 cover 语义的字段)
//
// 口径沿革:
//   v2.x(2026-11-18~19):blocked ⇔ ∃ 单一遮挡者覆盖 > 阈值(不求和)
//   v3(2026-11-22 设计确认):多张牌遮挡同一张牌时计算**总遮挡**——
//     blocked ⇔ 覆盖并集(全部更高牌的投影∩本牌顶面,矩形并集精确求积,
//     不计交叠双计)/ 顶面面积 > TILE.overlapThreshold
//     或 跨层侧边擦及顶面任意面积(侧边免阈条款,v2.2 保留:边缘擦碰是
//     真实的上沿遮挡,与面积求和哲学正交)
//   可见面积(Visibility)同为并集口径,两模块共用 unionArea/coverRectOf。
//   v3 消除了 v2.x 的口径缝隙("多张小遮挡拼满 → 不 blocked 但完全不可见")。
//   v4(2026-11-29 设计者裁定):侧向遮挡——同层牌的**顶面**边碰到本牌**顶面**的
//     左 / 右侧且有长度的重叠,即该侧被贴;**两侧都被贴** → 挡。只碰一个点不算,
//     侧面不算(只计顶面与顶面相邻),跨层不计。参照 Mahjong Solitaire 的取牌规则,
//     让同层牌也有先后次序。RULES.lateralBlock 可关(关闭 = v3 行为)。
//   v4.1(2026-11-30 设计者标注重构目标):索引以**关系为中心**重组——邻接关系列表
//     (coverRelations / lateralRelations)为单一事实源,按角色命名的双向名单
//     (coverBlocking / coverBlockedBy / horizontalBlocking / horizontalBlockedBy)
//     与按 bottom 分组的贡献缓存均为其派生;「拿走一张牌后重算受影响的牌」的各处
//     调用方(Board 增量刷新、代理的消除模拟、揭示预演)显式取纵向 ∪ 横向并集。
//
// 成对谓词(v3 起按用途拆分,禁止混用):
//   · coversAny(o,t)  —— o 对 t 有任意正面积覆盖贡献(z 更高,含同层
//     subZ 前后)。遮挡 DAG 的边:Depth / OcclusionTopology / 暴露扣减用。
//   · pressesOn(o,t)  —— v2.2 级"实质压迫"(面对面 > 阈值,或跨层侧边
//     擦及)。物理支撑语义:LayoutGen 支撑判定用,不随 blocked 口径变化。
//
// z 序:三键字典序 (layer, subZ ?? 0, tileId);
//      第三键兑现 tile.ts "未显式 subZ 时以关卡数组序兜底" 的约定。
// ============================================================================

import { Tile, TileDerived, UnitRect, Unit, TILE, RULES } from './tile';

// ─────────────────────────── 遮挡主体与公共谓词 ───────────────────────────

/** 遮挡判定主体:Tile 与位置骨架(深度计算等)共用的最小结构(单一事实源) */
export interface OcclusionSubject {
  tileId: number;
  gx: Unit;
  gy: Unit;
  layer: number;
  subZ?: number;
}

// ─────────────────────────── z 序 ───────────────────────────

/** z 序比较键:[layer, subZ(缺省 0), tileId(= 关卡数组序,兜底并列)] */
export type ZKey = readonly [number, number, number];

export function zKeyOf(t: OcclusionSubject): ZKey {
  return [t.layer, t.subZ ?? 0, t.tileId];
}

/** a 是否严格高于 b(z 字典序比较) */
export function isAbove(a: OcclusionSubject, b: OcclusionSubject): boolean {
  const ka = zKeyOf(a);
  const kb = zKeyOf(b);
  return ka[0] !== kb[0] ? ka[0] > kb[0]
       : ka[1] !== kb[1] ? ka[1] > kb[1]
       : ka[2] > kb[2];
}

// ─────────────────────────── 矩形派生 ───────────────────────────

/** 顶面矩形(信息面 = 点击命中区) */
export function faceRectOf(t: OcclusionSubject): UnitRect {
  return { x: t.gx, y: t.gy, w: TILE.w, h: TILE.h };
}

/** 侧面矩形(厚度足迹,顶面下缘向下 sideH;仅作为遮挡者参与) */
export function sideRectOf(t: OcclusionSubject): UnitRect {
  return { x: t.gx, y: t.gy - TILE.sideH, w: TILE.w, h: TILE.sideH };
}

/** 视觉体投影矩形 = 顶面 ∪ 侧面(同宽相接,恰为矩形) */
export function totalRectOf(t: OcclusionSubject): UnitRect {
  return { x: t.gx, y: t.gy - TILE.sideH, w: TILE.w, h: TILE.h + TILE.sideH };
}

// ─────────────────────────── 矩形交叠 ───────────────────────────

/** 轴对齐矩形交叠面积(unit²;不相交为 0) */
export function overlapArea(a: UnitRect, b: UnitRect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** 轴对齐矩形交集(无交返回 null) */
function intersectRect(a: UnitRect, b: UnitRect): UnitRect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

/** 轴对齐矩形集合的精确并集面积(坐标压缩 + 格胞中点采样;整数坐标无边界歧义)。
 *  blocked(v3 并集)与 Visibility(暴露扣减)共用。
 *  2026-11-30:坐标收集改显式循环——原 flatMap 不在工程编译目标的 lib 内,
 *  曾产生 12 条类型错误(级联);逻辑不变,输出逐值相同 */
export function unionArea(rects: ReadonlyArray<UnitRect>): number {
  if (rects.length === 0) return 0;
  const xsCoords: number[] = [];
  const ysCoords: number[] = [];
  for (const r of rects) {
    xsCoords.push(r.x, r.x + r.w);
    ysCoords.push(r.y, r.y + r.h);
  }
  const xs = Array.from(new Set(xsCoords)).sort((a, b) => a - b);
  const ys = Array.from(new Set(ysCoords)).sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i < xs.length - 1; i++) {
    for (let j = 0; j < ys.length - 1; j++) {
      const cx = (xs[i] + xs[i + 1]) / 2;
      const cy = (ys[j] + ys[j + 1]) / 2;
      for (const r of rects) {
        if (cx > r.x && cx < r.x + r.w && cy > r.y && cy < r.y + r.h) {
          area += (xs[i + 1] - xs[i]) * (ys[j + 1] - ys[j]);
          break;
        }
      }
    }
  }
  return area;
}

// ─────────────────────────── 成对谓词(v3 按用途拆分) ───────────────────────────

/** 覆盖贡献矩形:遮挡者投在被遮挡者顶面上的区域;无贡献返回 null。
 *  仅 z 更高者可覆盖(同层 = subZ/tileId 前后序,前排盖后排);
 *  跨层取 totalRect(顶面∪侧面,含侧边),同层仅 faceRect(侧边渗入由
 *  绘制顺序消化,v2.1 口径保留)。占据模型布局同层恒无交(subZ 布局才有)。 */
export function coverRectOf(occluder: OcclusionSubject, target: OcclusionSubject): UnitRect | null {
  if (!isAbove(occluder, target)) return null;
  const face = faceRectOf(target);
  const occ = occluder.layer > target.layer ? totalRectOf(occluder) : faceRectOf(occluder);
  return intersectRect(occ, face);
}

/** 正贡献谓词:o 对 t 有任意正面积覆盖(遮挡 DAG 边)。
 *  Depth / OcclusionTopology 使用;并集口径下的保守骨架——移除全部
 *  贡献者后 t 必暴露(充分),个体未必必要(可能存在冗余贡献者)。 */
export function coversAny(occluder: OcclusionSubject, target: OcclusionSubject): boolean {
  return coverRectOf(occluder, target) !== null;
}

/** 实质压迫谓词(v2.2 原语义):面对面覆盖 > 阈值,或跨层侧边擦及。
 *  物理支撑语义(LayoutGen 支撑判定/C3):一张牌须真正"压在"另一张上,
 *  单对判定,不随 blocked 并集口径变化。 */
export function pressesOn(occluder: OcclusionSubject, target: OcclusionSubject): boolean {
  if (!isAbove(occluder, target)) return false;
  const face = faceRectOf(target);
  if (overlapArea(faceRectOf(occluder), face) / (TILE.w * TILE.h) > TILE.overlapThreshold) return true;
  return occluder.layer > target.layer && overlapArea(sideRectOf(occluder), face) > 0;
}

/** 单对覆盖面积(unit²;仅供信息/调试)。blocked 判定以 computeOcclusion
 *  的并集口径为准(v3),勿用本函数复写。 */
export function occlusionArea(occluder: OcclusionSubject, target: OcclusionSubject): number {
  return overlapArea(coverRectOf(occluder, target) ?? { x: 0, y: 0, w: 0, h: 0 }, faceRectOf(target));
}

// ─────────────────────────── 遮挡关系索引(关系中心表示) ───────────────────────────

/** 一条纵向邻接关系(v4.1):top 的覆盖投在 bottom 顶面上的矩形 rect */
export interface CoverRelation {
  /** 关系中位于上方的牌 */
  top: number;
  /** 关系中位于下方的牌 */
  bottom: number;
  /** 覆盖贡献矩形(top 的 totalRect/faceRect 与 bottom 顶面的交集) */
  rect: UnitRect;
  /** 跨层且 top 的侧面擦及 bottom 顶面(纵向阻拦免阈条款的判定输入) */
  sideTouch: boolean;
}

/** 一条侧向贴着(v4):同层牌 by 的顶面贴到本牌顶面的 side 侧;lo / hi = 贴着段的纵向范围(半开)。
 *  仍由 collectLateral 返回(遮挡拓扑 / 感知出口表按牌取贴着者时用) */
export interface LateralTouch {
  /** 贴着的邻牌 tileId */
  by: number;
  side: 'left' | 'right';
  lo: Unit;
  hi: Unit;
}

/** 一条横向邻接关系(v4.1):left 的右边线与 right 的左边线相贴,贴着段 [start, end) */
export interface LateralRelation {
  /** 关系中位于左方的牌 */
  left: number;
  /** 关系中位于右方的牌 */
  right: number;
  /** 贴着段的起点(两顶面纵向重叠的起点) */
  start: Unit;
  /** 贴着段的终点(半开) */
  end: Unit;
}

/** 遮挡关系索引:固定牌位下的邻接关系与其引申阻拦的全部结构信息,与被压判定的
 *  阈值部分相分离。同一盘面的多次「移除若干张后再判被压」(消除模拟、揭示预演)
 *  共用一份,不必每次全盘重算。
 *  口径原则(2026-11-30 设计者确认):**cover 只记上下层级的覆盖性遮挡,
 *  同层的横向遮挡单列**,不混入 cover 语义的字段。
 *  表示法(v4.1,2026-11-30 设计者标注重构目标):**邻接关系列表为单一事实源**,
 *  按角色命名的双向名单与按 bottom 分组的贡献缓存均为其派生。 */
export interface OcclusionIndex {
  // ── 纵向 cover ──
  /** 全部纵向邻接关系(top 覆盖 bottom)——单一事实源 */
  coverRelations: CoverRelation[];
  /** id 作为 top:其覆盖阻拦的全部 bottom */
  coverBlocking: Map<number, number[]>;
  /** id 作为 bottom:覆盖阻拦它的全部 top */
  coverBlockedBy: Map<number, number[]>;
  // ── 横向 lateral ──
  /** 全部横向邻接关系(left 与 right 相贴)——单一事实源 */
  lateralRelations: LateralRelation[];
  /** id 作为横向遮挡者:其左侧 / 右侧被它挡住的邻牌 */
  horizontalBlocking: Map<number, { left: number[]; right: number[] }>;
  /** id 作为被横向遮挡者:其左侧 / 右侧挡住它的邻牌 */
  horizontalBlockedBy: Map<number, { left: number[]; right: number[] }>;
  // ── 规则开关与派生缓存 ──
  /** 建索引时侧向遮挡是否开启:被压判定按建索引时的规则走,不随 RULES 事后变化 */
  lateralOn: boolean;
  /** 派生缓存(由 coverRelations 构建,非独立事实源):bottom → 其各 top 的覆盖贡献明细。
   *  供被压判定(并集面积 + 免阈条款)与可见性按 bottom 取剩余贡献 */
  coverDetailByBottom: Map<number, Array<{ top: number; rect: UnitRect; sideTouch: boolean }>>;
  /** 全部牌的 tileId,升序(按它遍历即得升序的可点集) */
  order: number[];
}

/**
 * 收集遮挡关系(v3 + v4 口径的结构部分;computeOcclusion 的前半步):
 * 一次遍历同时产出纵向邻接关系(coverRelations)、横向邻接关系(lateralRelations)、
 * 按角色命名的双向名单,以及被压判定与可见性的按 bottom 贡献缓存。
 * 覆盖规则与 2026-11-22 裁定的 v3 并集口径同源;2026-11-24 把「收集」与「逐牌求面积」
 * 拆开供索引复用(消除模拟提速,方案甲);2026-11-29 加 v4 侧向贴着;
 * 2026-11-30 起以关系为中心重组(设计者标注重构目标)。
 */
function collectCovers(tiles: ReadonlyArray<Tile>): OcclusionIndex {
  const index: OcclusionIndex = {
    coverRelations: [], coverBlocking: new Map(), coverBlockedBy: new Map(),
    lateralRelations: [], horizontalBlocking: new Map(), horizontalBlockedBy: new Map(),
    coverDetailByBottom: new Map(),
    lateralOn: RULES.lateralBlock, order: [],
  };
  for (const t of tiles) {
    index.coverBlocking.set(t.tileId, []);
    index.coverBlockedBy.set(t.tileId, []);
    index.horizontalBlocking.set(t.tileId, { left: [], right: [] });
    index.horizontalBlockedBy.set(t.tileId, { left: [], right: [] });
    index.coverDetailByBottom.set(t.tileId, []);
    index.order.push(t.tileId);
  }

  const pushCover = (rel: CoverRelation): void => {
    index.coverRelations.push(rel);
    index.coverBlocking.get(rel.top)!.push(rel.bottom);
    index.coverBlockedBy.get(rel.bottom)!.push(rel.top);
    index.coverDetailByBottom.get(rel.bottom)!.push({ top: rel.top, rect: rel.rect, sideTouch: rel.sideTouch });
  };
  const pushLateral = (rel: LateralRelation): void => {
    index.lateralRelations.push(rel);
    index.horizontalBlocking.get(rel.right)!.left.push(rel.left);
    index.horizontalBlocking.get(rel.left)!.right.push(rel.right);
    index.horizontalBlockedBy.get(rel.left)!.right.push(rel.right);
    index.horizontalBlockedBy.get(rel.right)!.left.push(rel.left);
  };

  // 纵向 cover:z 高者盖低者(isAbove 已在 coverRectOf 内判);跨层侧边擦及记入关系
  for (let i = 0; i < tiles.length; i++) {
    for (let j = i + 1; j < tiles.length; j++) {
      const A = tiles[i];
      const B = tiles[j];
      if (A.status !== 'pile' || B.status !== 'pile') continue;
      const o = isAbove(B, A) ? B : A;
      const target = isAbove(B, A) ? A : B;
      const rect = coverRectOf(o, target);
      if (!rect) continue;
      pushCover({
        top: o.tileId,
        bottom: target.tileId,
        rect,
        sideTouch: o.layer > target.layer && overlapArea(sideRectOf(o), faceRectOf(target)) > 0,
      });
    }
  }

  // 横向 lateral:由共享几何函数导出(它按「被贴牌 → 贴着者 + 侧别」组织;
  // 每对在其两侧各记一条,这里只取 right 侧视角,每对恰重塑为一条关系)
  const lat = collectLateral(tiles);
  for (const [a, touches] of lat) {
    for (const c of touches) {
      if (c.side !== 'right') continue;
      pushLateral({ left: a, right: c.by, start: c.lo, end: c.hi });
    }
  }

  index.order.sort((a, b) => a - b);
  return index;
}

/** 侧向贴着表(v4,纯几何):tileId → 贴着它左 / 右两侧的同层牌。
 *  对每张牌 a:同层牌 b 的顶面横向范围盖住 a 的左边线或右边线,且两者的顶面纵向
 *  有长度的重叠 → b 贴着 a 的那一侧。
 *  只看顶面(坐标 gx / gy 与 TILE.w / h)——**侧面(厚度)不参与**,只计顶面与顶面相邻;
 *  gx 相同(同列)不算;只碰一个点(纵向重叠为 0)不算。
 *  输入可带 status(缺省视为在牌堆上);不在牌堆上的牌既不贴人也不被贴——与覆盖口径
 *  同一契约(computeOcclusion 可传入含槽内 / 已消牌的全量数组)。
 *  遮挡索引与遮挡拓扑共用本函数:Board、影子状态、代理看到的是同一套几何。 */
export function collectLateral(
  tiles: ReadonlyArray<OcclusionSubject & { status?: Tile['status'] }>,
): Map<number, LateralTouch[]> {
  const table = new Map<number, LateralTouch[]>();
  for (const t of tiles) table.set(t.tileId, []);
  const pile = tiles.filter(t => t.status === undefined || t.status === 'pile');
  for (const a of pile) {
    for (const b of pile) {
      if (b === a || b.layer !== a.layer || b.gx === a.gx) continue;
      const side: LateralTouch['side'] = b.gx > a.gx ? 'right' : 'left';
      const edge = side === 'right' ? a.gx + TILE.w : a.gx;     // 被贴的那条边线
      if (!(b.gx <= edge && edge <= b.gx + TILE.w)) continue;   // b 没碰到这条边线
      const lo = Math.max(a.gy, b.gy);
      const hi = Math.min(a.gy + TILE.h, b.gy + TILE.h);
      if (hi <= lo) continue;                                    // 只碰一个点
      table.get(a.tileId)!.push({ by: b.tileId, side, lo, hi });
    }
  }
  return table;
}

/** 被压判定(computeOcclusion 的后半步,对单张牌,按索引取数):
 *  blocked ⇔ 纵向:剩余覆盖贡献里有跨层侧边擦及,或剩余覆盖并集 / 顶面面积 > 阈值;
 *  或(v4,横向阻拦开启时)左右两侧都还有贴着的邻牌 */
function isBlockedBy(index: OcclusionIndex, target: number, removed: ReadonlySet<number>): boolean {
  let sideTouch = false;
  const rects: UnitRect[] = [];
  for (const c of index.coverDetailByBottom.get(target) ?? []) {
    if (removed.has(c.top)) continue;
    rects.push(c.rect);
    if (c.sideTouch) sideTouch = true;
  }
  if (index.lateralOn) {
    const hb = index.horizontalBlockedBy.get(target);
    if (hb && hb.left.some(id => !removed.has(id)) && hb.right.some(id => !removed.has(id))) return true;
  }
  return sideTouch || unionArea(rects) / (TILE.w * TILE.h) > TILE.overlapThreshold;
}

/**
 * 为一组固定牌位的 pile 牌建立遮挡关系索引(全量,一次)。
 * 输入须全部为 status === 'pile' 的牌(感知集即满足)。
 * 配合 blockedAfter 使用:同一盘面下任意移除集的被压判定,不必全盘重算。
 */
export function buildOcclusionIndex(tiles: ReadonlyArray<Tile>): OcclusionIndex {
  for (const t of tiles) {
    if (t.status !== 'pile') throw new Error(`buildOcclusionIndex: 牌 ${t.tileId} 不在堆上(status=${t.status})`);
  }
  return collectCovers(tiles);
}

/**
 * 索引法被压判定:移除 removed 之后,一张仍未被移除的牌是否被压。
 * 与 computeOcclusion(原盘面 − removed) 对该牌的 blocked 严格等价
 * (同一份覆盖贡献、同一判定式;tests/occlusion-v3 有等价性回归)。
 * 调用方负责保证 target 自身不在 removed 里。
 */
export function blockedAfter(index: OcclusionIndex, target: number, removed: ReadonlySet<number>): boolean {
  return isBlockedBy(index, target, removed);
}

/** 当前仍贴着 target 左 / 右两侧的同层牌(已移除的不计;纯几何,与规则开关无关)。
 *  两侧都非空 ⇔ target 被侧向遮挡(规则开启时)。供视觉反馈:点了被侧向遮挡的牌时标出邻牌 */
export function lateralBlockersAfter(
  index: OcclusionIndex, target: number, removed: ReadonlySet<number>,
): { left: number[]; right: number[] } {
  const hb = index.horizontalBlockedBy.get(target) ?? { left: [], right: [] };
  return {
    left: hb.left.filter(id => !removed.has(id)),
    right: hb.right.filter(id => !removed.has(id)),
  };
}

/** 由索引求一张牌的派生态(computeOcclusion 的后半步,对单张牌):按移除集 removed
 *  剔除已离开牌堆的遮挡者后判被压。与「在 tiles − removed 上重算 computeOcclusion」
 *  对该牌逐字段相同;牌堆每次只少一张时(Board.pick)用它只重算受影响的牌。
 *  不在牌堆上的牌:blocked / clickable 均为 false(不看覆盖) */
export function deriveAfter(index: OcclusionIndex, target: Tile, removed: ReadonlySet<number>): TileDerived {
  const blocked = target.status === 'pile' && isBlockedBy(index, target.tileId, removed);
  return {
    blocked,
    clickable: target.status === 'pile' && !blocked,
    faceRect: faceRectOf(target),
    sideRect: sideRectOf(target),
    totalRect: totalRectOf(target),
  };
}

/** 由索引求全部牌的派生态(computeOcclusion 的后半步,全量;移除集为空)。
 *  已有索引时用它,不要再调 computeOcclusion 重复收集一遍 */
export function deriveOcclusion(index: OcclusionIndex, tiles: ReadonlyArray<Tile>): Map<number, TileDerived> {
  const none = new Set<number>();
  const result = new Map<number, TileDerived>();
  for (const t of tiles) result.set(t.tileId, deriveAfter(index, t, none));
  return result;
}

// ─────────────────────────── 全量重算 ───────────────────────────

/**
 * 计算全部牌的派生态(tileId → TileDerived)。
 * 每次牌堆变化(点击入槽 / 消除 / 撤回 / 洗牌)后调用;O(n²) 收集 + 并集求积,n ≤ ~150。
 *
 * blocked(v3 并集口径):
 *   覆盖并集 / 顶面面积 > TILE.overlapThreshold,或跨层侧边擦及(免阈条款);
 * 仅 status === 'pile' 的牌作为遮挡者参与;
 * clickable = status === 'pile' && !blocked。
 *
 * 2026-11-24 起内部拆为「收集遮挡关系」+「逐牌求面积」两步(规则不变):
 *   collectCovers → deriveOcclusion;输入全为 pile 牌且需要反复按移除集
 *   求被压时(消除模拟、揭示预演),改用 buildOcclusionIndex + deriveOcclusion +
 *   blockedAfter,收集只做一次。
 *   Board 自 2026-11-24 起只在构造 / 撤回 / 洗牌后全量调用;点击入槽只少一张牌,
 *   改用 buildOcclusionIndex + deriveAfter 只重算受影响的牌(消除不动牌堆,不必重算)。
 */
export function computeOcclusion(tiles: ReadonlyArray<Tile>): Map<number, TileDerived> {
  return deriveOcclusion(collectCovers(tiles), tiles);
}
