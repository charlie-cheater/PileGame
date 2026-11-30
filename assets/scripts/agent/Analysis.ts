// ============================================================================
// Analysis.ts — 仿真玩家代理 · ②分析(纯逻辑):主观视图 → 结构认知
//
// 本文件实现分析阶段的第一批算子(2026-11-22 验收范围):
//   · 遮挡关系:感知子集内的成对上下边(coversAny 正贡献口径,v3)
//   · 遮挡深度:computeDepths(感知子集)——代理自建深度(真实深度的下界,
//     隐藏边未计入;感知边集单调增长,P1 投影)
//   · 揭露闭包:遮挡传递闭包大小(全部揭露需先移除的牌数,2026-11-23)
//   · 可点性:computeOcclusion(感知子集)——v3 等价定理下与真值一致
//   · 对账(主观 clickable vs 真值)不进本结果,分析保持纯主观(2026-11-23 移除
//     AnalysisResult.clickConflicts):验收对账在 tests 侧,运行期校验在 Runner 驱动侧
//
// 效用/槽压/犹豫度等评估算子属后续批次,输入亦为本文件的产物。
// 2026-11-23:reveal/groups/matches 全部内化为 analyze() 的产出
// (AnalysisResult 子属性),独立查询函数不再导出——②分析的对外入口收敛为 analyze。
// 2026-11-24(设计者指示):AnalysisResult 只保留③决策与④操作实际读取的数据——
//   遮挡边列表 edges、深度报告 depth、揭露效能 reveal 三项决策阶段不读,
//   停止随 analyze 计算;它们仍是分析的产物,改由 analyzeStructure 按需产出
//   (编辑器调试面板与验收测试用),决策路径不再为此付费。
// 2026-11-24(去重):同一次分析内不再重复计算——遮挡邻接由遮挡关系索引得出
//   (不再另跑一遍 coversAny 成对循环)、闭包大小与匹配挖掘区共用一次 DFS
//   (不再另建 OcclusionTopology)、同类归组只做一次;各产出逐项不变。
// ============================================================================

import { UnitRect } from '../core/tile';
import { coversAny, buildOcclusionIndex, deriveOcclusion, deriveAfter, blockedAfter, coverRectOf, unionArea,
  OcclusionIndex } from '../core/Occlusion';
import { computeDepths, DepthReport } from '../core/Depth';
import { SLOT_COUNT } from '../core/Board';
import { SubjectiveView, UNKNOWN_ELEMENT } from './Perception';

/** 感知子集内的一条遮挡边(above 覆盖 below) */
export interface OcclusionEdge {
  above: number;
  below: number;
  /** 跨层边(true)/ 同层 subZ 前后边(false) */
  crossLayer: boolean;
}

/** ②分析的产物:只含③决策与④操作实际读取的数据(2026-11-24)。
 *  纵向阻拦的两向数据(coverBlocking / coverBlockedBy)不在此重复投影——
 *  直接读 occlusion 索引(v4.1,2026-11-30 设计者裁定) */
export interface AnalysisResult {
  /** tileId → 遮挡传递闭包大小 = 全部揭露该牌需先移除的牌数
   *  (感知子集口径;沿索引的 coverBlockedBy 做记忆化 DFS,成员与匹配消耗的挖掘区
   *  同出 makeClosureIndex。2026-11-23 起作为匹配消耗的挖掘计量——闭包同时
   *  涵盖扇入宽度与链深,取代"最长链深度"代理:被 3 张浅牌同压 → 3,
   *  被单链深埋 3 层 → 3) */
  closureSize: Map<number, number>;
  /** 主观可拿性缓存:感知集每张牌「代理认为能否直接拿到」。
   *  = 未被纵向压 且 至少一侧空(出口表保守判定,v4)⇒ 主观可拿 ⊆ 真值可拿。
   *  blocked 为其补(感知集条目内恒互补),不再单独存;矩形几何随牌位可算,不入缓存 */
  clickable: Map<number, boolean>;
  /** 遮挡关系索引(2026-11-24):感知集内邻接关系与其引申阻拦的结构部分
   *  (coverRelations / lateralRelations + 四份按角色名单),由同一次
   *  收集得出。消除模拟与揭示预演按「移除若干张后再判被压」查询它(blockedAfter),
   *  不必每次全盘重算——同一次分析内各模拟共用;纵向阻拦的两向查询
   *  (coverBlocking / coverBlockedBy)亦直接读它 */
  occlusion: OcclusionIndex;
  /** 同类归组报告(随分析产出) */
  groups: GroupReport;
  /** 匹配机会报告(随分析产出) */
  matches: MatchReport;
}

/** 结构补充:③决策不读取、故不随 analyze 计算的三项(2026-11-24)。
 *  由 analyzeStructure 按需产出——编辑器调试面板与验收测试用。 */
export interface StructureExtras {
  /** 感知子集内的遮挡边集(DAG;真实遮挡 DAG 的可见子图) */
  edges: OcclusionEdge[];
  /** 代理自建深度报告(waves[0] = 主观立即可点波次) */
  depth: DepthReport;
  /** 揭露效能(独占遮挡口径) */
  reveal: RevealUtility;
}

/** ②分析:主观视图 → 决策所需的结构认知 + 派生报告(同类归组 / 匹配机会)。
 *  只接收主观视图,不接收任何真值(对账见 Runner / tests)。
 *  不产出 edges / depth / reveal(决策不读),需要时另调 analyzeStructure。
 *
 *  同一次分析内不重复计算(2026-11-24;各产出逐项不变):遮挡关系只收集一次
 *  ——派生态出自同一份索引;闭包成员只
 *  求一次——闭包大小与匹配消耗的挖掘区共用;同类归组只做一次 */
export function analyze(view: SubjectiveView): AnalysisResult {
  const tiles = view.perceived;

  // 遮挡关系只收集一次:索引(结构)+ 派生态(由索引逐牌求面积)
  const occlusion = buildOcclusionIndex(tiles);

  // 侧向出口表(v4,感知阶段产物)→ 主观可拿性:两侧都还有贴着者(看得见的,
  // 或按风险偏向推断的看不见的)的牌不能拿。推断口径 = 邻位上方有覆盖即判有
  // (2026-11-30 设计者裁定)⇒ 主观可拿 ⊆ 真值可拿,差为保守代价(方向性:
  // 不会把不能拿的判成能拿)。规则关闭时感知阶段不出表,此处跳过(v3 行为)
  // 主观可拿性缓存:未被纵向压(索引派生)且未被横向两侧同时贴住(出口表门控)。
  // 出口表的保守判定(v4)⇒ 主观可拿 ⊆ 真值可拿,差为保守代价(方向性:不会把
  // 不能拿的判成能拿)。规则关闭时无出口表,缓存 = 纵向判定(v3 行为)
  const none = new Set<number>();
  const clickable = new Map<number, boolean>();
  for (const t of tiles) clickable.set(t.tileId, deriveAfter(occlusion, t, none).clickable);
  if (view.lateral) {
    for (const [id, s] of view.lateral) {
      const leftBlocked = s.left.visible.length + s.left.hidden.length > 0;
      const rightBlocked = s.right.visible.length + s.right.hidden.length > 0;
      if (leftBlocked && rightBlocked && clickable.get(id)) clickable.set(id, false);
    }
  }

  // 揭露闭包:传递闭包大小 = 闭包成员数(DAG 无环)。成员由记忆化 DFS 求得,
  // 下面匹配消耗的挖掘区用的是同一份(输入 = 索引的纵向阻拦反向名单)
  const closureOf = makeClosureIndex(occlusion.coverBlockedBy);
  const closureSize = new Map<number, number>();
  for (const t of tiles) closureSize.set(t.tileId, closureOf(t.tileId).length);

  // 组装:基础结构先行,派生报告依序产出(均消费 analysis 本体)
  const analysis = { closureSize, clickable, occlusion } as AnalysisResult;
  analysis.groups = groupByIdentity(view, analysis);
  analysis.matches = matchOpportunities(view, analysis, analysis.groups, closureOf);
  return analysis;
}

/** 结构补充(按需):遮挡边列表 / 深度报告 / 揭露效能。
 *  ③决策不读取这三项,故不随 analyze 计算(2026-11-24);编辑器调试面板与
 *  验收测试需要时调用。与停算之前的 analyze 产出逐项相同 */
export function analyzeStructure(view: SubjectiveView): StructureExtras {
  const tiles = view.perceived;
  const edges: OcclusionEdge[] = [];
  for (let i = 0; i < tiles.length; i++) {
    for (let j = i + 1; j < tiles.length; j++) {
      const a = tiles[i];
      const b = tiles[j];
      if (coversAny(a, b)) {
        edges.push({ above: a.tileId, below: b.tileId, crossLayer: a.layer !== b.layer });
      } else if (coversAny(b, a)) {
        edges.push({ above: b.tileId, below: a.tileId, crossLayer: a.layer !== b.layer });
      }
    }
  }
  return { edges, depth: computeDepths(tiles), reveal: revealUtility(view, edges) };
}

// ─────────────────────────── 分析扩展:揭露效能 ───────────────────────────

/** 一对独占覆盖的面积记录(occluder above 对被遮挡者 below 的独占像素量) */
export interface ExclusiveCover {
  above: number;
  below: number;
  /** 独占面积(unit²,整数):全并集 − 去掉 above 后的并集
   *  = 移除 above 后 below 顶面立即新暴露的像素量 */
  area: number;
}

/** 揭露效能(独占遮挡口径;2026-11-23 起内化为分析产出,2026-11-24 起由
 *  analyzeStructure 按需产出,见 StructureExtras.reveal) */
export interface RevealUtility {
  /** tileId → 独占遮挡数(感知子集口径,真实值的下界;全部感知牌入表,无为 0)。
   *  独占 = 至少一像素仅由它覆盖 = exclusivePairs 按 above 计数;
   *  与索引 coverBlocking(全部投影)的差 = 冗余覆盖被剔除,二者非重复 */
  count: Map<number, number>;
  /** 全场最大值(0 = 无任何独占遮挡) */
  max: number;
  /** 独占覆盖 pair 清单(分布事实;「谁独占遮挡谁」按 above 分组即得,
   *  不再单列 direct 字段——2026-11-23 移除,消费端按需重建) */
  exclusivePairs: ExclusiveCover[];
  /** tileId → 独占面积合计(unit²;count 的面积版标量,张数王 ≠ 面积王可能) */
  area: Map<number, number>;
  /** 全场最大独占面积合计(0 = 无) */
  maxArea: number;
}

/**
 * 揭露效能 v1.6(2026-11-23):独占遮挡数 + 独占面积数据。
 *
 * 直接遮挡 ⇔ 遮挡者 o 对 t 顶面的覆盖中,存在**仅由 o 覆盖的像素**
 * (并集面积严格大于去掉 o 之后的并集)——即"移除 o 立即暴露新像素"。
 * 2026-11-22 初版(投影相交即计数)的缺陷:顶层牌投影一路探到 L1/L0,
 * 真实计数虚高至 10,而移除后那些像素仍被中间层盖着(冗余覆盖)——
 * 骑缝直接压着的 4 张才是真实揭落对象,独占口径与移除语义精确对应。
 * v1.6 起 pair 同时记录独占面积(= 上述并集差值,原被丢弃):
 * 张数把"一丝"与"半张"算成同一个 1,面积才是能改变状态转移的量
 * (过识别阈值 0.25 / 压回 blocked 阈值 18% 都以 unit² 计);分布按
 * pair 保留,聚合/加权方式留给③决策消费端选择。
 *
 * 理论:不考虑其他因素时,独占遮挡数越多,移除这张牌的揭露收益越大。
 * 迭代方向:按被遮挡者加权(暴露比/深度/可点性)、定向揭落加成
 * (被遮挡者恰为槽内牌的伴);张数→面积的标量替换属③决策消费侧选择
 * (数据 v1.6 已就位)。
 * 口径注意(主观,2026-11-23 用户指示):全部计算基于感知子集,不做全知——
 *   · pair 范围 = 遮挡者与被遮挡者均在感知集内(真实 pair 集的子集,计数为下界);
 *   · 单个 pair 的主观独占面积 ≥ 真值:被遮挡像素上若还压着未感知的隐藏牌,
 *     代理不可知,该像素仍计入可见遮挡者的独占(主观语义"我移走它就能看到
 *     下面"——真值上露出的可能是隐藏牌的顶面,即⑤预期阶段的惊讶来源)。
 *
 * 2026-11-23 起内化为分析的产出步骤;2026-11-24 起只由 analyzeStructure
 * 按需产出(③决策不读取揭露效能)。direct 字段已移除
 * (exclusivePairs 按 above 分组即得)。
 */
function revealUtility(view: SubjectiveView, edges: ReadonlyArray<OcclusionEdge>): RevealUtility {
  const byId = new Map(view.perceived.map(t => [t.tileId, t]));

  // 按被遮挡者聚合 coverRect
  const coversOf = new Map<number, Array<{ above: number; rect: UnitRect }>>();
  for (const e of edges) {
    const a = byId.get(e.above);
    const b = byId.get(e.below);
    if (!a || !b) continue;
    const rect = coverRectOf(a, b);
    if (!rect) continue;
    let arr = coversOf.get(b.tileId);
    if (!arr) { arr = []; coversOf.set(b.tileId, arr); }
    arr.push({ above: a.tileId, rect });
  }

  // 独占判定:全并集 − 去掉该遮挡者后的并集 = 独占面积(> 0 即独占)
  const exclusivePairs: ExclusiveCover[] = [];
  coversOf.forEach((covers, belowId) => {
    const rects = covers.map(c => c.rect);
    const areaAll = unionArea(rects);
    for (let i = 0; i < covers.length; i++) {
      const others = rects.filter((_, j) => j !== i);
      const exclusive = areaAll - unionArea(others);
      if (exclusive > 0) {
        exclusivePairs.push({ above: covers[i].above, below: belowId, area: exclusive });
      }
    }
  });

  // 独占遮挡数:pair 按 above 计数(全部感知牌入表,无为 0)
  const count = new Map<number, number>(view.perceived.map(t => [t.tileId, 0]));
  let max = 0;
  for (const p of exclusivePairs) count.set(p.above, count.get(p.above)! + 1);
  count.forEach(n => { if (n > max) max = n; });

  // 独占面积合计(与 count 同形:全部感知牌入表,无为 0)
  const area = new Map<number, number>(view.perceived.map(t => [t.tileId, 0]));
  let maxArea = 0;
  for (const p of exclusivePairs) {
    area.set(p.above, (area.get(p.above) ?? 0) + p.area);
  }
  area.forEach(a => { if (a > maxArea) maxArea = a; });

  return { count, max, exclusivePairs, area, maxArea };
}

// ─────────────────────────── 获取成本(v3 闭包口径,单一事实源) ───────────────────────────

/**
 * 获取成本(v3,2026-11-23 设计裁定):可点 1 / 被压 1 + 闭包大小。
 * 纯闭包口径——不再混入最长链深度(深度只回答轮次,不回答资源);
 * 闭包同时涵盖扇入宽度与链深。
 *
 * 用途:仅为**排序估计**——决定每元素的配对候选序(launcher = 成本最低者)。
 * 它不是消耗:配对的真实消耗以 MatchOpportunity.matchCost(消除模拟的
 * 净占用峰值)为准,两者不必有大小关系。
 */
export function flatCostOf(tileId: number, analysis: AnalysisResult): number {
  if (analysis.clickable.get(tileId) === true) return 1;
  return 1 + (analysis.closureSize.get(tileId) ?? 0);
}

// ─────────────────────────── 分析扩展:同类归组 ───────────────────────────

/** 已识别同型牌的单条记录(找伴素材) */
export interface IdentifiedTileRecord {
  tileId: number;
  clickable: boolean;
}

/** 同一元素类型的已识别牌分组 */
export interface ElementGroup {
  elementId: string;
  /** 在堆中且身份已识别(含被压不可点;未识别的 '?' 牌不参与归组) */
  pile: IdentifiedTileRecord[];
  /** 槽内同型牌 tileId(入槽即识别,身份恒可知) */
  slot: number[];
}

export interface GroupReport {
  /** elementId → 分组(仅含当前视图中已识别的类型) */
  groups: Map<string, ElementGroup>;
  /** 已识别的 pile 牌总数 */
  identifiedPileCount: number;
  /** 感知在但身份未识别的 pile 牌数 */
  unknownPileCount: number;
}

/**
 * 同类归组:找出当前全部可识别的牌,按元素类型记录。
 * 范围 = 当前主观视图(pile 已识别 + 槽内全知);不含历史已消除牌
 * (剩余张数推算属内部状态/记忆模型,后续扩展点)。
 * 2026-11-23 起内化为 analyze 的产出步骤(随 AnalysisResult.groups 返回),
 * 不再单独导出。
 */
function groupByIdentity(view: SubjectiveView, analysis: AnalysisResult): GroupReport {
  const groups = new Map<string, ElementGroup>();
  const ensure = (id: string): ElementGroup => {
    let g = groups.get(id);
    if (!g) {
      g = { elementId: id, pile: [], slot: [] };
      groups.set(id, g);
    }
    return g;
  };

  let unknown = 0;
  for (const t of view.perceived) {
    if (t.elementId === UNKNOWN_ELEMENT) { unknown++; continue; }
    ensure(t.elementId).pile.push({
      tileId: t.tileId,
      clickable: analysis.clickable.get(t.tileId) === true,
    });
  }
  for (const s of view.slot) ensure(s.elementId).slot.push(s.tileId);

  return {
    groups,
    identifiedPileCount: view.perceived.length - unknown,
    unknownPileCount: unknown,
  };
}



// ─────────────────────────── 分析扩展:匹配消耗(启动牌 × 目标牌) ───────────────────────────

/** 闭包成员索引工厂:对遮挡邻接(谁压着我)做记忆化 DFS,返回「某张牌的全部
 *  前置遮挡者」查询(tileId 升序确定性输出)。揭露闭包大小(closureSize)与
 *  匹配消耗的挖掘区、消除模拟的挖牌候选同出此一处(2026-11-24 起不再为
 *  closureSize 另建 OcclusionTopology——那只为取 allBlockers 的长度)。 */
function makeClosureIndex(
  coverBlockedBy: ReadonlyMap<number, ReadonlyArray<number>>,
): (id: number) => number[] {
  const memo = new Map<number, number[]>();
  return (id: number): number[] => {
    const hit = memo.get(id);
    if (hit) return hit;
    const set = new Set<number>();
    const walk = (x: number): void => {
      for (const b of coverBlockedBy.get(x) ?? []) {
        if (!set.has(b)) { set.add(b); walk(b); }
      }
    };
    walk(id);
    const arr = [...set].sort((a, b) => a - b);
    memo.set(id, arr);
    return arr;
  };
}

/** 配对候选牌(槽内或已识别 pile 牌) */
export interface MatchTileRef {
  tileId: number;
  /** 单张获取成本(闭包口径 = flatCostOf):槽内 0 / 可点 1 / 被压 1 + 闭包大小。
   *  仅用于配对候选排序(launcher = 成本最低者);不是消耗——
   *  真实消耗见 MatchOpportunity.matchCost(消除模拟的净占用峰值) */
  acquireCost: number;
  /** 闭包大小(遮挡传递闭包 = 全部揭露需先移除的牌数)。槽内 = 0;可点牌通常也是 0,
   *  但被不足阈值的细条盖住时可点而闭包不为 0——匹配类型不看它,看可点性 */
  revealCount: number;
  /** 是否已在槽中(成本 0 的启动牌) */
  inSlot: boolean;
}

/** 匹配类型(描述性分类,由两张牌的成本形态导出) */
export type MatchType = 'close' | 'double' | 'hold' | 'dig';

/** 匹配消耗的分解数据(消除模拟的记账结果;matchCost = peak) */
export interface MatchCostBreakdown {
  /** 挖掘区 = 闭包(launcher) ∪ 闭包(target) 的成员(tileId 升序)。
   *  并集口径:两牌共享的前置(遮挡拓扑上的共同路径)只计一次 */
  region: number[];
  /** 模拟开始时槽内已有的牌(既成事实,不计入净占用;被用于配对时净占用随之 −1) */
  preexisting: number[];
  /** 逐步净占用序列(每次拿牌后的阶段 2 读数;峰值 = 其最大值)。
   *  首元素对应 launcher 入槽(若 launcher 已在槽内则不入槽,序列从挖 target 起) */
  occupancy: number[];
  /** 滞留牌:这条路线**自己带进槽**、模拟结束时仍出不去的牌(伴被压或身份未知)。
   *  不含模拟开始时槽内原有的牌——那是既成事实(见 preexisting),与这条路线无关;
   *  原有的牌若到结束时仍在槽里,也不会出现在这里(2026-11-25 设计者裁定) */
  residual: number[];
  /** 模拟的拿牌次数 */
  steps: number;
  /** 模拟的拿牌顺序(每次拿的 tileId,含清槽阶段;长度 = steps)——完成该匹配的
   *  执行计划。可执行性(峰值 ≤ 空槽)正是针对这套顺序得出的,决策照此执行
   *  才能兑现(2026-11-24 新增,供 dig 梯取第一步) */
  picks: number[];
  /** 胜出的拿牌策略(各策略跑一遍取峰值最小者;平分取靠前者) */
  strategy: SimStrategy;
  /** 到配对完成为止的拿牌次数(2026-11-25 设计者指示):launcher 与 target 都离场时的
   *  累计拿牌数,含完成配对的那一拿;配对完成后的清槽拿牌不计(与 steps 之差即清槽)。
   *  close / double 恒为 1 / 2 */
  pairPicks: number;
  /** 外部资源使用计数(2026-11-27 设计者指示):达成配对的过程中使用了多少
   *  闭包以外的牌——计划拿牌(picks)里不属于挖掘区(region)的张数,即清槽
   *  与 settle 时为模拟带入牌找的「闭包外可点伴」。0 = 路线自洽(只动自己
   *  挖掘区内的牌);越大 = 路线越依赖挖掘区外的资源 */
  external: number;
}

export interface MatchOpportunity {
  elementId: string;
  /** 配对的稳定身份:无序 tileId 对(tileId 升序)。launcher / target 是**派生角色**
   *  (获取成本低者,平则 tileId 小者),不是身份——拾取后牌入槽成本变 0,同一对牌
   *  会角色互换、类型升级(double → close),身份不变。逐 match 的差分与 ⑤对账
   *  以此对齐;以 (launcher, target) 有序组当身份,角色互换会被算成「消失 + 新增」
   *  而虚增(2026-11-24 曾因此失真,按元素计绕开;2026-11-25 报告阶段补身份字段) */
  readonly pairId: readonly [number, number];
  /** 启动牌:配对两张中获取成本最低者(槽内牌成本 0,存在即恒为启动牌) */
  launcher: MatchTileRef;
  /** 目标牌:另一张(次低成本) */
  target: MatchTileRef;
  /** 匹配类型(close / double / hold / dig;由两张牌能否直接拿到导出,分类不需要验算) */
  type: MatchType;
  /** 匹配消耗 = 消除模拟的**净占用峰值**:完成这次配对,最多同时占几个新槽位。
   *  单位 = 槽位格数,可与空槽数直接比较(peak ≤ 空槽数 ⇔ 执行得下去)。
   *  空槽视为无限(模拟不因槽满中断)。
   *  **报告期只验算 close / double 型**(pair-complete 的可执行门槛与拾取差分的分量
   *  要读它们);**hold / dig 型只分类不验算**——消耗与槽位占用等数据由 dig 梯按需
   *  报告期即逐条验算(2026-11-25 设计者指示:对所有 hold / dig 配对组合模拟) */
  matchCost?: number;
  /** 消耗分解(挖掘区 / 原有槽内牌 / 占用序列 / 剩余)。hold / dig 型验算前为 undefined */
  cost?: MatchCostBreakdown;
  /** 当前空槽数是否不小于 matchCost(由模拟结果与资源直接比较得出)。
   *  hold / dig 型验算前为 undefined */
  executable?: boolean;
}

export interface MatchReport {
  /** 全部配对(2026-11-25 设计者定稿:**全量清单**——每个元素名下所有候选两两配对
   *  都记录并分类;取代 2026-11-24 的「close / double 全留、需挖掘的每元素只留获取
   *  成本最低的一条」)。排序:已验算的(close / double)在前按消耗升序,
   *  未验算的(hold / dig)在后;同段内按 elementId / 启动牌 / 目标牌 */
  opportunities: MatchOpportunity[];
  /** elementId → 该元素的全部配对(顺序同 opportunities) */
  byElement: Map<string, MatchOpportunity[]>;
  /** 当前空槽数 */
  emptySlots: number;
  /** 各类型配对计数(全量清单口径) */
  byType: { close: number; double: number; hold: number; dig: number };
}

/** 候选牌是否「可直接拿到」:已在槽内,或主观可点(获取成本 = 1)。
 *  匹配类型与配对保留都看它,不看闭包大小——被不足阈值的细条盖住的牌闭包不为 0,
 *  但仍然可点(2026-11-24 核对:占据模型的盘面上不出现,任意叠放的盘面上会出现) */
const isTakeable = (c: MatchTileRef): boolean => c.inSlot || c.acquireCost === 1;

/**
 * 匹配机会报告(2026-11-25 设计者定稿的报告职责):遍历感知集,把每个元素名下
 * **全部**候选两两配对记录下来并做基本分类(close / double / hold / dig),
 * 供③决策的各梯按类型取用(slot-close 收 close,pair-complete 收 double,dig 收
 * hold / dig)。启动牌 = 获取成本低者(槽内牌成本 0,存在即恒为启动牌)。
 *
 * 分类(由两张牌「能否直接拿到」导出;不看闭包大小——被不足阈值的细条盖住的牌
 * 可点而闭包不为 0):槽内 + 可点 = close;两张可点 = double;
 * 一张能拿到、另一张被压 = hold;两张都被压 = dig。
 *
 * 验算(2026-11-25 设计者指示:报告期对所有 hold / dig 类型的配对组合模拟):
 *   **全部配对**报告期即验算(挖掘区 → 消除模拟 → 净占用峰值 → 可执行性),
 *   matchCost / 滞留牌(cost.residual)/ executable 逐条可得;决策各梯直接读报告,
 *   dig 梯不再有出手时验算的开销。历史分工(同日早前「close / double 报告期验算、
 *   hold / dig 只分类,dig 出手按需验算」)撤销——拾取差分的「新增可执行 / 峰值
 *   下降」分量随之恢复对全部类型的覆盖(「挖掘变便宜」重新可见)
 *
 * 模拟规则(simulateMatch,详见该处):空槽视为无限;每步四阶段,峰值取消除之前;
 * 净占用扣除模拟开始时已有的槽内牌;挖牌只拿各自闭包内的成员;清槽只找槽内或
 * 当前可点的伴。共同路径只计一次、可合并项的消化、+1 还是 +2,都是模拟的自然结果。
 *
 * 候选规则的推论(穷举 57699 组几何核实):挖掘区内那张同元素牌压着某候选时,
 *   它必不比被压者贵,会被选为 target——「中间的那张被选为 target」是规则的正确行为。
 *
 * 主观口径:全部基于感知视图;未识别/隐藏的牌不在候选与闭包内,峰值为真实值的下界。
 * 2026-11-23 起内化为 analyze 的产出步骤(随 AnalysisResult.matches 返回)。
 * 入参 groups / closureOf 由 analyze 算好传入(同类归组与闭包成员只求一次)。
 */
function matchOpportunities(
  view: SubjectiveView,
  analysis: AnalysisResult,
  groups: GroupReport,
  closureOf: (id: number) => number[],
): MatchReport {
  const emptySlots = SLOT_COUNT - view.slot.length;

  const opportunities: MatchOpportunity[] = [];

  groups.groups.forEach(g => {
    // 候选:槽内(至多 1 张,成本 0)+ 已识别 pile 牌(成本 = flatCostOf)
    const candidates = matchCandidatesOf(g, analysis);
    if (candidates.length < 2) return;   // 伴不可见/单张:当前信息下不成对

    // 全部两两配对:逐条验算(挖掘区 → 消除模拟 → 峰值/滞留牌/可执行性)
    for (let i = 0; i < candidates.length; i++) {
      for (let j = i + 1; j < candidates.length; j++) {
        opportunities.push(opportunityOf(view, analysis, closureOf, g.elementId, candidates[i], candidates[j]));
      }
    }
  });

  // 已验算(close / double)在前按消耗升序,未验算(hold / dig)在后;
  // 同段内按 elementId / 启动牌 / 目标牌(确定性)
  opportunities.sort((a, b) =>
    (b.matchCost !== undefined ? 1 : 0) - (a.matchCost !== undefined ? 1 : 0)
    || (a.matchCost ?? Infinity) - (b.matchCost ?? Infinity)
    || (a.elementId < b.elementId ? -1 : a.elementId > b.elementId ? 1 : 0)
    || a.launcher.tileId - b.launcher.tileId
    || a.target.tileId - b.target.tileId);

  const byElement = new Map<string, MatchOpportunity[]>();
  for (const o of opportunities) {
    const arr = byElement.get(o.elementId);
    if (arr) arr.push(o);
    else byElement.set(o.elementId, [o]);
  }

  const byType = { close: 0, double: 0, hold: 0, dig: 0 };
  opportunities.forEach(o => { byType[o.type]++; });

  return { opportunities, byElement, emptySlots, byType };
}

/** 某元素的配对候选牌:槽内(至多 1 张,成本 0)+ 已识别 pile 牌(成本 = flatCostOf)。
 *  报告期的配对枚举(matchOpportunities)取自同一份候选 */
function matchCandidatesOf(g: ElementGroup, analysis: AnalysisResult): MatchTileRef[] {
  const candidates: MatchTileRef[] = [];
  if (g.slot.length > 0) {
    candidates.push({ tileId: g.slot[0], acquireCost: 0, revealCount: 0, inSlot: true });
  }
  for (const r of g.pile) {
    candidates.push({
      tileId: r.tileId,
      acquireCost: flatCostOf(r.tileId, analysis),
      revealCount: analysis.closureSize.get(r.tileId) ?? 0,
      inSlot: false,
    });
  }
  return candidates;
}

/** 配对内排序:启动牌 = 获取成本低者(平则 tileId 小者);目标牌 = 另一张 */
function orderPair(p: MatchTileRef, q: MatchTileRef): [MatchTileRef, MatchTileRef] {
  return p.acquireCost < q.acquireCost
    || (p.acquireCost === q.acquireCost && p.tileId < q.tileId) ? [p, q] : [q, p];
}

/** 配对的稳定身份:无序 tileId 对(tileId 升序);与 launcher / target 角色无关 */
function pairIdOf(a: MatchTileRef, b: MatchTileRef): [number, number] {
  return a.tileId < b.tileId ? [a.tileId, b.tileId] : [b.tileId, a.tileId];
}

/** 配对分类(由两张牌能否直接拿到导出;分类不需要验算):槽内 + 可点 = close;
 *  两张可点 = double;一张能拿到、另一张被压 = hold;两张都被压 = dig */
function classifyPair(launcher: MatchTileRef, target: MatchTileRef): MatchType {
  return launcher.inSlot
    ? (isTakeable(target) ? 'close' : 'hold')
    : isTakeable(launcher)
      ? (isTakeable(target) ? 'double' : 'hold')
      : 'dig';
}

/**
 * 验算一条配对(报告期的唯一验算路径;verifyMatches 的幂等重算同出此一处):
 * 挖掘区 → 消除模拟(两组贪心取最小)→ 消耗分解 → 可执行性。
 */
function opportunityOf(
  view: SubjectiveView,
  analysis: AnalysisResult,
  closureOf: (id: number) => number[],
  elementId: string,
  p: MatchTileRef,
  q: MatchTileRef,
): MatchOpportunity {
  const [launcher, target] = orderPair(p, q);

  // 挖掘区:两牌闭包并集(共同路径只计一次;tileId 升序)
  const regionSet = new Set<number>();
  for (const id of closureOf(launcher.tileId)) regionSet.add(id);
  for (const id of closureOf(target.tileId)) regionSet.add(id);
  const region = [...regionSet].sort((a, b) => a - b);

  const sim = simulateMatch(view, launcher.tileId, target.tileId, region, closureOf,
    analysis.occlusion, analysis.clickable);

  return {
    elementId, pairId: pairIdOf(launcher, target), launcher, target,
    type: classifyPair(launcher, target),
    matchCost: sim.peak,
    cost: {
      region,
      preexisting: sim.preexisting,
      occupancy: sim.occupancy,
      residual: sim.residual,
      steps: sim.steps,
      picks: sim.picks,
      pairPicks: sim.pairPicks,
      external: sim.external,
      strategy: sim.strategy,
    },
    executable: SLOT_COUNT - view.slot.length >= sim.peak,
  };
}

/**
 * 幂等重算一条已验算的配对(2026-11-25 起报告期已对全部配对验算,本函数不再有
 * 「补验算」职责,保留为测试的「同一条代码路径」对账入口与工具用):对每条重跑
 * 挖掘区 → 消除模拟 → 可执行性,返回新记录(入参不动)。闭包索引批量共用一份
 */
export function verifyMatches(
  view: SubjectiveView,
  analysis: AnalysisResult,
  pairs: ReadonlyArray<MatchOpportunity>,
): MatchOpportunity[] {
  if (pairs.length === 0) return [];
  const closureOf = makeClosureIndex(analysis.occlusion.coverBlockedBy);
  return pairs.map(p => opportunityOf(view, analysis, closureOf, p.elementId, p.launcher, p.target));
}

// ─────────────────────────── 消除模拟(匹配消耗的前向模型,主观) ───────────────────────────

/**
 * 模拟用的可点性状态(2026-11-24,消除模拟提速):
 *   · 初始:各牌是否可点直接取主分析的可拿性缓存(不重算)
 *   · remove(x):记入已移除集;只重算「被 x 压着、且此刻仍被压」的牌
 *     ——x 不压的牌不受影响;已可点的牌不会变回不可点(P1 单调性)
 *   · clickable():按 tileId 升序返回未移除且未被压的牌
 *
 * 与「每步在感知集 − 已移除集上跑 computeOcclusion」严格等价:
 * 任一张牌的被压只取决于它自己的剩余遮挡者,而遮挡关系在固定盘面上不变
 * (tests/occlusion-v3 有等价性回归)。
 */
function createClickTracker(
  view: SubjectiveView,
  occlusion: OcclusionIndex,
  clickable: Map<number, boolean>,
) {
  const removed = new Set<number>();
  const blocked = new Map<number, boolean>();
  for (const t of view.perceived) {
    blocked.set(t.tileId, clickable.get(t.tileId) !== true);
  }
  return {
    removed,
    remove(id: number): void {
      removed.add(id);
      // 受影响的牌 = 被 id(覆盖)压着的 ∪ 顶面贴着 id 左右的(v4 侧向遮挡开启时;
      // 纵向 coverBlocking 与横向 horizontalBlocking 都来自遮挡索引,可能重叠——重复重算幂等)
      const hb = occlusion.lateralOn ? (occlusion.horizontalBlocking.get(id) ?? { left: [], right: [] }) : { left: [], right: [] };
      const deps = [...(occlusion.coverBlocking.get(id) ?? []), ...hb.left, ...hb.right];
      for (const t of deps) {
        if (!blocked.get(t)) continue;
        blocked.set(t, blockedAfter(occlusion, t, removed));
      }
    },
    clickable(): number[] {
      const ids: number[] = [];
      for (const id of occlusion.order) {
        if (!removed.has(id) && !blocked.get(id)) ids.push(id);
      }
      return ids;
    },
  };
}

interface MatchSimulation {
  /** 净占用峰值(= matchCost) */
  peak: number;
  /** 模拟开始时槽内已有的牌 */
  preexisting: number[];
  /** 逐步净占用序列(阶段 2 读数) */
  occupancy: number[];
  /** 滞留牌:这条路线自己带进槽、模拟结束时仍出不去的牌(不含槽内原有的牌) */
  residual: number[];
  /** 拿牌次数 */
  steps: number;
  /** 拿牌顺序(每次 take 的 tileId,与 steps 对应) */
  picks: number[];
  /** 到配对完成为止的拿牌次数 */
  pairPicks: number;
  /** 外部资源使用计数:计划拿牌里不属于挖掘区的张数(见 MatchCostBreakdown.external) */
  external: number;
  /** 胜出的拿牌策略(两组各跑一遍取峰值最小者;见 SimStrategy) */
  strategy: SimStrategy;
}

/**
 * 消除模拟的拿牌策略(2026-11-25 设计裁定 A+B:更好的贪心规则,在多组顺序上
 * 各跑一遍,取峰值最小者)。单遍贪心得到的峰值依赖拿牌顺序,未必是可能的最小
 * 消耗(实测:现状策略在约 75% 的需挖掘匹配上高于真实最小值,平均高 1.6 格)。
 *
 *   'dig-only'  现状:只挖闭包。挖某张牌时,其闭包内能立即闭对的成员优先,
 *                其余按 tileId 升序
 *   'settle-first'  能消先消:挖掘途中,若槽内**模拟带入的**牌有伴当前可点,
 *                先拿它进来消掉(腾槽);否则同 dig-only
 *
 * 已否决的方向(实测):主动清「两张都可点」的同元素对——拿的多是与本次挖掘
 * 无关的牌,且会让启动牌/目标牌各自跟第三张同元素牌配掉,得到虚假的低峰值。
 * 两张都在闭包外的牌成对消掉,不可能降低闭包的峰值。
 */
export type SimStrategy = 'dig-only' | 'settle-first';
const SIM_STRATEGIES: ReadonlyArray<SimStrategy> = ['dig-only', 'settle-first'];

/**
 * 消除模拟:在主观视图上把 launcher 与 target 配掉,记账净占用峰值。
 * 对 SIM_STRATEGIES 各跑一遍,返回峰值最小者(平分取靠前的策略;再平分取拿牌少者)。
 *
 * 状态:removed = 已拿走的牌。可点性 =「感知集 − removed」上的被压判定。
 * 2026-11-24 起不再每步全盘重算,改用遮挡关系索引增量维护(结果与全盘重算
 * 严格等价,见 createClickTracker):初始状态直接取主分析的可拿性缓存;
 * 此后每拿走一张牌,只有被这张牌压着的牌可能变化,且被压只会变为可点
 * (P1 单调性)——已可点的牌不再重算。每步从约 30 次求面积降到约 2~3 次。
 * 槽内牌的身份:模拟开始时已有的取自 view.slot;模拟中拿进来的取自主观视图
 * (未识别牌以 UNKNOWN_ELEMENT 入槽,永不配对 → residual)。
 *
 * 槽内牌按来源区分(2026-11-25 设计裁定)——决定它能否在模拟中配对、去哪找伴:
 *   · **原有的**(模拟开始时就在槽里):只在闭包内找伴。去闭包外找,等于在模拟
 *     本次匹配的过程中夹带了一个无关的 close 操作
 *   · **模拟带入的**(挖掘途中从闭包里拿进来的):可以去闭包外找伴——为它清槽
 *     是挖掘的一部分(仍只找当前可点的,不找被遮盖的)
 * 启动牌若本身是原有槽内牌(hold 型),它等待的目标牌就在闭包里,不受影响。
 *
 * 净占用 = 槽内总数 − 原有牌数。原有牌在模拟中只会与闭包内的牌配对,故这个
 * 基数在过程中恒定。
 *
 * 不干扰本次配对:为模拟带入的牌找伴时,不拿与启动牌/目标牌同元素的牌——
 * 否则它们可能在槽里跟第三张同元素牌配掉,而不是彼此配对。
 *
 * 逐步记账见 MatchCostBreakdown.occupancy。
 */
export function simulateMatch(
  view: SubjectiveView,
  launcherId: number,
  targetId: number,
  region: ReadonlyArray<number>,
  closureOf: (id: number) => number[],
  occlusion: OcclusionIndex,
  clickable: Map<number, boolean>,
  /** 只跑指定策略(测试对照用);缺省 = 全部策略取峰值最小者 */
  only: SimStrategy | null = null,
): MatchSimulation {
  const elemOf = new Map<number, string>();
  for (const t of view.perceived) elemOf.set(t.tileId, t.elementId);
  for (const s of view.slot) elemOf.set(s.tileId, s.elementId);

  /** 模拟开始时槽内已有的牌(净占用的基数;模拟中数量恒定或只减) */
  const preexisting: number[] = view.slot.map(s => s.tileId);
  const preexistingSet = new Set<number>(preexisting);
  const base = preexisting.length;
  const regionSet = new Set<number>(region);
  /** 本次配对的两张牌的元素——找伴时不碰同元素的其它牌 */
  const pairElems = new Set<string>();
  for (const id of [launcherId, targetId]) {
    const e = elemOf.get(id);
    if (e !== undefined && e !== UNKNOWN_ELEMENT) pairElems.add(e);
  }

  /** 单遍模拟:按策略 strategy 走一条拿牌轨迹 */
  const runOnce = (strategy: SimStrategy): Omit<MatchSimulation, 'strategy'> => {
    /** 模拟槽:tileId 列表(保持入槽序;消除时移除) */
    const slot: number[] = preexisting.slice();
    /** 模拟带入槽内的牌(来源标记;不在其中的即原有牌) */
    const brought = new Set<number>();

    const occupancy: number[] = [];
    const residual: number[] = [];
    const picks: number[] = [];
    let peak = 0;
    let steps = 0;
    /** 到配对完成为止的拿牌次数:两张配对牌都离场时的累计拿牌数 */
    let pairPicks = 0;

    /** 已移除集 + 各牌当前是否被压(增量维护,见 createClickTracker) */
    const tracker = createClickTracker(view, occlusion, clickable);
    const removed = tracker.removed;
    /** 当前主观可点牌(升序) */
    const clickableNow = (): number[] => tracker.clickable();

    /** 某张配对牌是否已离场:模拟开始时就在槽里的,看它是否已被配掉;
     *  从堆上拿进来的,看它是否已被拿走 */
    const gone = (id: number): boolean =>
      preexistingSet.has(id) ? slot.indexOf(id) < 0 : removed.has(id);

    /** 槽内的 x 能否与牌 y 配对(来源规则):
     *  本次配对的 (launcher, target) → 总是可以(它们本就该配;
     *    hold 型的 launcher 是原有牌、target 是挖出来的,正是「原有牌找闭包内的伴」);
     *  其余:两张都是模拟带入的 → 可以;
     *       至少一张是原有牌 → 另一张必须在闭包内(原有的只找闭包内的伴) */
    const canPairInSim = (x: number, y: number): boolean => {
      const xIsPair = x === launcherId || x === targetId;
      const yIsPair = y === launcherId || y === targetId;
      if (xIsPair || yIsPair) return xIsPair && yIsPair;      // 配对牌只跟彼此配
      if (brought.has(x) && brought.has(y)) return true;
      return regionSet.has(x) || regionSet.has(y);
    };

    /** 阶段 ③:槽内可配对的同元素对全部消除(直到无对可消)。
     *  能否配对统一由 canPairInSim 判定(来源规则 + 本次配对只跟彼此配) */
    const settle = (): void => {
      let paired = true;
      while (paired) {
        paired = false;
        outer: for (let i = 0; i < slot.length; i++) {
          const a = slot[i];
          const e = elemOf.get(a);
          if (e === undefined || e === UNKNOWN_ELEMENT) continue;
          for (let j = i + 1; j < slot.length; j++) {
            const b = slot[j];
            if (elemOf.get(b) !== e || !canPairInSim(a, b)) continue;
            slot.splice(j, 1);
            slot.splice(i, 1);
            brought.delete(a);
            brought.delete(b);
            paired = true;
            break outer;
          }
        }
      }
    };

    /** 仍在堆上的感知牌(未拿走、不在槽内) */
    const onPile = (id: number): boolean =>
      !removed.has(id) && !slot.some(x => x === id);

    /** 拿一张牌:阶段 ①②③④(只对仍在堆上的牌生效) */
    const take = (id: number): void => {
      if (!onPile(id)) return;
      tracker.remove(id);
      picks.push(id);
      slot.push(id);                            // ① 入槽占位
      brought.add(id);                          // 模拟带入(原有的牌不经 take 入槽)
      const net = slot.length - base;           // ② 统计占用 —— 峰值在此读取
      occupancy.push(net);
      if (net > peak) peak = net;
      settle();                                 // ③ 检查匹配并消除
      steps++;                                  // ④(占用由下次 ② 重读)
      if (pairPicks === 0 && gone(launcherId) && gone(targetId)) {
        pairPicks = steps;                      // 配对恰在此拿完成
      }
    };

    /** 本次配对是否已完成:两张牌都已离场
     *  (不用 Array.includes(ES2016)——编辑器编译目标的 lib 不含它,以工程级类型检查为准) */
    const pairDone = (): boolean =>
      removed.has(launcherId) && removed.has(targetId)
      && slot.indexOf(launcherId) < 0 && slot.indexOf(targetId) < 0;

    /** 为槽内「模拟带入的」牌找当前可点的伴(策略 settle-first 与清槽阶段共用)。
     *  只为模拟带入的牌找——原有的槽内牌不在此清(它们的伴只在闭包内,
     *  挖掘中该配的已在 settle 里配了)。伴可以去闭包外找,但须当前可点
     *  (不找被遮盖的),且不与本次配对的牌同元素(避免干扰本次配对)。
     *  按入槽序检查第一张有伴的;伴取 tileId 最小者。无则 undefined */
    const findMateForBrought = (): number | undefined => {
      const click = clickableNow();
      for (const x of slot) {
        if (!brought.has(x)) continue;
        const e = elemOf.get(x);
        if (e === undefined || e === UNKNOWN_ELEMENT || pairElems.has(e)) continue;
        const mate = click.find(id => onPile(id) && elemOf.get(id) === e);
        if (mate !== undefined) return mate;
      }
      return undefined;
    };

    // ── 主循环:配掉 launcher 与 target ──
    // 挖开 goal:反复拿其当前可点的闭包成员,直到 goal 可点,再拿 goal。
    const digAndTake = (goal: number): void => {
      const own = new Set(closureOf(goal));
      let guard = 0;
      while (!pairDone() && !removed.has(goal) && guard++ < view.perceived.length + 4) {
        if (strategy === 'settle-first') {
          const m = findMateForBrought();
          if (m !== undefined) { take(m); continue; }
        }
        const click = clickableNow();
        if (click.some(id => id === goal)) { take(goal); return; }
        // 候选:可点 ∧ 属于 goal 的闭包 ∧ 属于挖掘区 ∧ 仍在堆上
        const cands = click.filter(id => own.has(id) && regionSet.has(id) && onPile(id));
        if (cands.length === 0) break;            // 闭包挖空仍不可点(隐藏牌所致):中止
        // 优先拿能立即闭对的(须符合来源规则);同级 tileId 升序
        const slotElems = new Set(slot.map(id => elemOf.get(id)));
        const closing = cands.filter(id => slotElems.has(elemOf.get(id)));
        take((closing.length > 0 ? closing : cands)[0]);
      }
    };

    // launcher 已在槽内(模拟开始时持有的那张)则不再入槽——它的占位是既成事实
    if (!preexistingSet.has(launcherId)) digAndTake(launcherId);
    digAndTake(targetId);

    // ── 清槽:为「模拟带入的」槽内牌找当前可点的伴(可去闭包外) ──
    // 原有的槽内牌不在此清——它们的伴只在闭包内,挖掘过程中该配的已在 settle 里配了
    let acted = true;
    let guard = 0;
    while (acted && guard++ < view.perceived.length + 4) {
      acted = false;
      const m = findMateForBrought();
      if (m !== undefined) { take(m); acted = true; }
    }

    // 结束时仍在模拟槽里的牌 = 原有的 + 这条路线带入而出不去的。residual 只记后者:
    // 原有的牌是模拟开始时的既成事实(另记 preexisting),与这条路线无关
    for (const id of slot) {
      if (!preexistingSet.has(id)) residual.push(id);
    }
    let external = 0;
    for (const id of picks) {
      if (regionSet.has(id) || id === launcherId || id === targetId) continue;
      external++;                                  // 闭包以外的牌(配对两张是目标,不计)
    }
    return { peak, preexisting, occupancy, residual, steps, picks, pairPicks, external };
  };

  // ── A+B:各策略跑一遍,取峰值最小者 ──
  let best: MatchSimulation | null = null;
  for (const strategy of only ? [only] : SIM_STRATEGIES) {
    const r = runOnce(strategy);
    if (best === null
        || r.peak < best.peak
        || (r.peak === best.peak && r.steps < best.steps)) {
      best = { ...r, strategy };
    }
  }
  return best!;
}

// ─────────────────────────── 揭示预演(③决策的前向模型,主观) ───────────────────────────

/** 预演后变可点的直接目标(逐张记激活类型) */
export interface ForecastClickable {
  tileId: number;
  /** 激活类型(全部主观判据):
   *  closes —— 下一步拿它即闭对(值 1.0):该元素在槽内,
   *            或与本次拿的这张同元素——它入槽后即是伴
   *  pairs  —— 该元素另有已识别牌,预演后亦可点 → 双亮对(值 0.8)
   *  lone   —— 可点但无已知可配的伴(值 0.2) */
  activation: 'closes' | 'pairs' | 'lone';
  /** 隐藏风险 [0,1]:预演露出的区域里代理看不到任何牌覆盖的占比——
   *  该「空白」可能是桌面,也可能是隐藏牌的顶面。**当前恒 0**(2026-11-23
   *  用户裁定:计算暂缓,另有后续计划);④后对账时可据此校准 */
  hiddenRisk: number;
}

/** 预演后仍不可点的直接目标(记是否「再拿一张就可点」) */
export interface ForecastNonClickable {
  tileId: number;
  /** near = 剩余直接遮挡者里有主观可点牌(再拿一张即可点,值 1);
   *  far = 剩余遮挡者全被压(值 0)。轮次口径,一跳数据可得 */
  near: boolean;
}

/** 揭示预演报告:假移除一张牌后,其直接覆盖的牌的预期变化 */
export interface RevealForecast {
  /** 被假想移除的牌 */
  removed: number;
  /** 预演后变可点的目标(按 tileId 升序) */
  clickable: ForecastClickable[];
  /** 预演后暴露增加但仍不可点的目标(按 tileId 升序) */
  nonClickable: ForecastNonClickable[];
  /** Σ 激活值(closes 1.0 / pairs 0.8 / lone 0.2)——求和不归一:
   *  揭 3 张优势牌好过 2 张(2026-11-23 裁定;布局规则下单次揭露 ≤ 4 张) */
  activationSum: number;
  /** near 张数(求和口径,与 activationSum 一致) */
  nearCount: number;
}

/** 激活类型的分值 */
const ACTIVATION_VALUE = { closes: 1.0, pairs: 0.8, lone: 0.2 } as const;

/**
 * 揭示预演:假想移除 removed 后,它**直接覆盖**的牌里哪些会变可点(2026-11-23)。
 *
 * 口径:
 *   · 假设集合 = perceived \ {removed}。2026-11-24 起不再全盘重算:移除一张牌
 *     只可能让它直接压着的牌(即下面的 targets)改变可点性,其余牌沿用主分析的
 *     可拿性缓存;targets 逐张查遮挡关系索引(blockedAfter),与在假设集合上重算
 *     computeOcclusion 严格等价
 *   · 只看「我纵向阻拦(coverBlocking)的牌 + 我横向贴着的牌」的直接目标,不看传递闭包
 *   · clickable = 原 blocked ∧ 假设集合上 clickable;其余(暴露增加但仍被压)
 *     归 nonClickable
 *   · 激活判据(主观):closes 看槽内同元素,或与本次拿的这张同元素
   *     (它入槽后即是伴;2026-11-23 补:原实现把被拿的牌当作从游戏中消失,
   *     这类牌被误判为 lone);pairs 看感知集内同元素已识别牌
   *     且该牌在假设集合上亦可点(含「同批揭出」的双亮对)
 *
 * 主观盲区(系统性、方向性):m 原盖住的像素下可能有隐藏牌顶面露出,而隐藏牌
 *   不在感知集——预演看不见,故预演的可点性是**乐观估计**(只会多估)。
 *   这正是⑤预期的惊讶来源,不是 bug;hiddenRisk 字段为其量化预留位。
 *
 * 不预演深度:只做这一步(拿 removed → 看直接覆盖),不套娃;预算 = 广度
 *   即目标集的长度,布局规则下单次揭露 ≤ 4 张,无需截断。
 */
export function simulateReveal(
  removed: number,
  view: SubjectiveView,
  analysis: AnalysisResult,
): RevealForecast {
  const gone = new Set<number>([removed]);
  const occlusion = analysis.occlusion;
  const byId = new Map(view.perceived.map(t => [t.tileId, t]));
  const clickableNow = new Set<number>(
    view.perceived.filter(t => analysis.clickable.get(t.tileId) === true)
      .map(t => t.tileId));
  const slotElems = new Set(view.slot.map(s => s.elementId));
  // 被拿的牌入槽后即是其同元素的伴(身份未识别时无从判断)
  const removedTile = byId.get(removed);
  const removedElem = removedTile && removedTile.elementId !== UNKNOWN_ELEMENT
    ? removedTile.elementId : undefined;

  // 直接目标中,预演后变可点的牌(先收集,再逐张判激活——pairs 需要同批结果)
  // v4:目标集 = 我压着的(覆盖)+ 我贴着的(侧向遮挡开启时)——拿走一张牌,
  // 两个方向的牌的可拿性都可能变化
  const hb = occlusion.lateralOn ? (occlusion.horizontalBlocking.get(removed) ?? { left: [], right: [] }) : { left: [], right: [] };
  const targets = [...new Set([
    ...(analysis.occlusion.coverBlocking.get(removed) ?? []),
    ...hb.left,
    ...hb.right,
  ])].sort((a, b) => a - b);
  const became: number[] = [];
  const nonClickable: ForecastNonClickable[] = [];
  for (const t of targets) {
    const wasBlocked = analysis.clickable.get(t) !== true;
    const nowClickable = !blockedAfter(occlusion, t, gone);
    if (wasBlocked && nowClickable) {
      became.push(t);
    } else {
      // near:剩余直接遮挡者里有主观可点牌(仅对原本被压、预演后仍被压的目标)
      if (wasBlocked) {
        const rest = (analysis.occlusion.coverBlockedBy.get(t) ?? []).filter(b => b !== removed);
        nonClickable.push({ tileId: t, near: rest.some(b => clickableNow.has(b)) });
      }
    }
  }

  const clickable: ForecastClickable[] = became.map(t => {
    const tile = byId.get(t);
    let activation: ForecastClickable['activation'] = 'lone';
    if (tile && tile.elementId !== UNKNOWN_ELEMENT) {
      if (slotElems.has(tile.elementId) || (removedElem !== undefined && tile.elementId === removedElem)) {
        activation = 'closes';
      } else {
        const identified = view.perceived.filter(p =>
          p.tileId !== t && p.tileId !== removed && p.elementId === tile.elementId);
        // 注:不用 Array.includes(ES2016)——编辑器编译目标的 lib 不含它
        // (与 Occlusion.flatMap 的历史问题同类,以工程级类型检查为准)
        const inBatch = (id: number): boolean => became.indexOf(id) >= 0;
        if (identified.length > 0 && identified.some(p =>
          clickableNow.has(p.tileId) || inBatch(p.tileId))) {
          activation = 'pairs';
        }
      }
    }
    return { tileId: t, activation, hiddenRisk: 0 };
  });

  return {
    removed,
    clickable,
    nonClickable,
    activationSum: clickable.reduce((s, c) => s + ACTIVATION_VALUE[c.activation], 0),
    nearCount: nonClickable.filter(n => n.near).length,
  };
}
