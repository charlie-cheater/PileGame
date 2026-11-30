// ============================================================================
// Perception.ts — 仿真玩家代理 · ①感知(纯逻辑,零节点依赖)
//
// 感知边界(2026-11-22 设计定稿):
//   · 感知集 = 有可见像素的 pile 牌(exposedArea > 0)+ 槽内牌(全可见)
//   · 身份通道:exposedRatio ≥ identifyThreshold(当前 0.25)才识别;未识别
//     牌拷贝时遮蔽 elementId → UNKNOWN_ELEMENT(单阈值,⏳ 两段式 B' 待设计)
//   · 几何字段(gx/gy/layer)随拷贝保留——仅作排序载体,深度由分析阶段重建
//   · 隐藏牌(exposedArea = 0)对代理不存在:不进感知集
//
// v3 等价定理(2026-11-22):感知子集上重算的覆盖并集 = 真实并集
// (任一被盖像素的最上层绘制者必为可见牌)⇒ 分析阶段的主观 clickable
// 精确等于真值;代理的不确定性只残留在 身份 与 隐藏节点的存在/揭示。
//
// 侧向出口表(v4,2026-11-30 设计者裁定):RULES.lateralBlock 开启时,感知阶段
// 为每张看得见的牌记录左右两侧的状态(出口表)——这一侧是空、被哪些看得见的
// 牌贴着、还是(推断)有一张看不见的牌贴着。推断口径(风险偏向,设计者裁定):
// 某一侧的候选邻位(同层、贴着这一侧、不与任何看得见的同层牌重叠的位置——
// 同层牌互不重叠,重叠处不可能有牌)上方只要存在被上层牌遮挡的情况,就认定
// 那里有一张看不见的侧向遮挡牌。后果:主观可拿 ⊆ 真值可拿(保守方向),
// 与真值的差 = 保守代价;遮挡关系的真值不随感知域变化(牌不可见时关系仍在),
// 出口表只是代理对不完整信息的判定。
// ============================================================================

import { Board } from '../core/Board';
import { Tile, ElementId, RULES, TILE } from '../core/tile';
import { collectLateral, totalRectOf, overlapArea, faceRectOf } from '../core/Occlusion';

/** 身份未识别牌的 elementId 哨兵 */
export const UNKNOWN_ELEMENT: ElementId = '?';

export interface TileExposure {
  tileId: number;
  /** 暴露比例(0~1,像素真值) */
  exposedRatio: number;
  /** 完全暴露(无任何覆盖) */
  fullyExposed: boolean;
  /** 身份已识别(暴露比例达到识别阈值) */
  identityKnown: boolean;
}

/** 侧向出口表的单侧状态(v4): */
export interface LateralSideStatus {
  /** 这一侧看得见的贴着者(tileId 升序) */
  visible: number[];
  /** 推断的看不见的贴着者:候选邻位上方有任一上层牌覆盖的位置(gy 升序,可能多张)。
   *  图案未知(牌不可见);风险偏向口径——只增不减,被拒/露面后由后续阶段修正 */
  hidden: number[];
}

/** 主观视图:①感知的输出,②分析的全部输入 */
export interface SubjectiveView {
  /** 感知到的 pile 牌(拷贝;未识别者 elementId 已遮蔽;status 归一为 'pile') */
  perceived: ReadonlyArray<Tile>;
  /** 槽内牌(拷贝,全可见,不遮蔽) */
  slot: ReadonlyArray<Tile>;
  /** 感知/识别状态(perceived 每张;暴露数据来自像素真值) */
  exposure: Map<number, TileExposure>;
  /** 侧向出口表(仅 RULES.lateralBlock 开启时产出):感知集每张牌左右两侧的状态。
   *  ②分析的主观可拿性 = 未被压 且 至少一侧「空」(既无可见贴着者、也无推断的隐藏贴着者) */
  lateral?: ReadonlyMap<number, { left: LateralSideStatus; right: LateralSideStatus }>;
  /** 感知时刻 pile 总数(轮廓统计;隐藏牌数量可知,位置不可知) */
  totalPileCount: number;
}

export interface PerceptionOptions {
  /** 识别阈值:exposedRatio ≥ 此值判为认出印花(当前 0.25,⏳ 两段式待定) */
  identifyThreshold?: number;
}

/** ①感知:Board(全知)→ 主观视图(受限) */
export function perceive(board: Board, opts: PerceptionOptions = {}): SubjectiveView {
  const threshold = opts.identifyThreshold ?? 0.25;
  const real = board.getVisibleState();

  const perceived: Tile[] = [];
  const exposure = new Map<number, TileExposure>();
  for (const t of board.allTiles()) {
    if (t.status !== 'pile') continue;
    const vis = real.byTile.get(t.tileId);
    if (!vis || vis.exposedArea <= 0) continue;          // 无可见像素 → 不感知

    const identityKnown = vis.exposedRatio >= threshold;
    perceived.push({
      ...t,
      status: 'pile',
      slotIndex: null,
      elementId: identityKnown ? t.elementId : UNKNOWN_ELEMENT,
    });
    exposure.set(t.tileId, {
      tileId: t.tileId,
      exposedRatio: vis.exposedRatio,
      fullyExposed: vis.fullyExposed,
      identityKnown,
    });
  }

  return {
    perceived,
    slot: board.slotTiles().map(t => ({ ...t })),
    exposure,
    totalPileCount: board.pileCount(),
    lateral: RULES.lateralBlock ? buildLateralExits(perceived, board) : undefined,
  };
}

/** 侧向出口表(v4):感知集每张牌左右两侧的状态。
 *  可见贴着者与真值同一几何(collectLateral,只含感知集内的牌);
 *  隐藏贴着者按风险偏向口径推断(见 SubjectiveView.lateral 注)。
 *  候选邻位:与这张牌同层、顶面贴着这一侧、且不与任何看得见的同层牌重叠
 *  (同层牌互不重叠,重叠处不可能有牌)、在板面内的位置;上方只要有任一
 *  看得见的上层牌盖到,即认定那里有一张看不见的贴着牌。 */
function buildLateralExits(
  perceived: ReadonlyArray<Tile>,
  board: Board,
): Map<number, { left: LateralSideStatus; right: LateralSideStatus }> {
  const table = collectLateral(perceived);
  const out = new Map<number, { left: LateralSideStatus; right: LateralSideStatus }>();
  const uppersOf = new Map<number, Tile[]>();
  const sameLayerOf = new Map<number, Tile[]>();
  for (const t of perceived) {
    if (!uppersOf.has(t.layer)) uppersOf.set(t.layer, []);
    if (!sameLayerOf.has(t.layer)) sameLayerOf.set(t.layer, []);
    for (const u of perceived) {
      if (u.layer > t.layer) uppersOf.get(t.layer)!.push(u);
      else if (u.layer === t.layer && u.tileId !== t.tileId) sameLayerOf.get(t.layer)!.push(u);
    }
  }
  for (const t of perceived) {
    const entry = {
      left: { visible: [], hidden: [] } as LateralSideStatus,
      right: { visible: [], hidden: [] } as LateralSideStatus,
    };
    for (const c of table.get(t.tileId) ?? []) entry[c.side].visible.push(c.by);
    const uppers = uppersOf.get(t.layer)!;
    if (uppers.length > 0) {
      const sameLayer = sameLayerOf.get(t.layer)!;
      for (const side of ['left', 'right'] as const) {
        const cx = side === 'left' ? t.gx - TILE.w : t.gx + TILE.w;
        // 候选邻位:与 t 纵向有重叠的全部整数位置;不出板面(gy ≥ sideH 为 I5 下界)
        for (let cy = t.gy - TILE.h + 1; cy < t.gy + TILE.h; cy++) {
          if (cy < TILE.sideH) continue;
          if (cx < 0 || cx + TILE.w > board.boardSize.w) continue;
          const rect = { x: cx, y: cy, w: TILE.w, h: TILE.h };
          if (sameLayer.some(u => overlapArea(faceRectOf(u), rect) > 0)) continue;
          if (uppers.some(u => overlapArea(totalRectOf(u), rect) > 0)) entry[side].hidden.push(cy);
        }
      }
    }
    entry.left.visible.sort((a, b) => a - b);
    entry.right.visible.sort((a, b) => a - b);
    entry.left.hidden.sort((a, b) => a - b);
    entry.right.hidden.sort((a, b) => a - b);
    out.set(t.tileId, entry);
  }
  return out;
}
