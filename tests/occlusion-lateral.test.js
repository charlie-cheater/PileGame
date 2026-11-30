// ============================================================================
// occlusion-lateral.test.js — 侧向遮挡(v4,2026-11-29 设计者裁定)回归(node 直跑,不依赖 cc)
//
// 规则(RULES.lateralBlock,默认开;关闭 = v3 行为):
//   同层牌的顶面边碰到本牌顶面的左 / 右侧、且有长度的重叠 → 该侧被贴;
//   只碰一个点不算;侧面(厚度)碰到不算——只计顶面与顶面相邻;跨层不算;同列(gx 相同)不算;
//   两侧都被贴 → 不能拿。参照 Mahjong Solitaire 的取牌规则。
//
// 覆盖:
//   · 判定本体:合成盘上逐条钉住规则条款(直接建索引,不经 Board)
//   · Board 端到端:拿走邻牌后两侧的牌解锁;点了被贴住的牌 pick 被拒;lateralBlockersOf
//   · 性质:不存在「互相贴死」的一圈;代理主观可点性 = 真值;朴素玩家合法清盘 ⇒ 求解器必解
//   (增量重算 ≡ 全量重算由 board-state 套件按当前规则覆盖;影子状态 ≡ Board 由 shadow-state lockstep 覆盖)
//
// 编译:
//   npx -y -p typescript@5.4.5 tsc assets/scripts/core/*.ts \
//     assets/scripts/agent/Perception.ts assets/scripts/agent/Analysis.ts \
//     assets/scripts/agent/Ladder.ts assets/scripts/agent/Runner.ts \
//     --rootDir assets/scripts --outDir temp/v3check \
//     --module commonjs --target es2019 --skipLibCheck --esModuleInterop
//   node tests/occlusion-lateral.test.js
// ============================================================================

const LAYOUT = require('../assets/data/layouts/test_layout.json');
const { Board } = require('../temp/v3check/core/Board');
const { RULES } = require('../temp/v3check/core/tile');
const {
  buildOcclusionIndex, blockedAfter, lateralBlockersAfter, computeOcclusion,
} = require('../temp/v3check/core/Occlusion');
const { fillSlots, buildFilledLevel } = require('../temp/v3check/core/RandomFill');
const { generateLayout } = require('../temp/v3check/core/LayoutGen');
const { lcg } = require('../temp/v3check/core/LevelBuilder');
const { solvePile } = require('../temp/v3check/core/PileSolver');
const { runAgent } = require('../temp/v3check/agent/Runner');
const { ladderPolicy } = require('../temp/v3check/agent/Ladder');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}  ${detail ?? ''}`); }
}
if (!RULES.lateralBlock) { console.error('前置失败:RULES.lateralBlock 应默认开启'); process.exit(2); }

/** 最小 Tile(纯逻辑测试用);[elementId, gx, gy, layer] */
const mk = ([elementId, gx, gy, layer], tileId) =>
  ({ tileId, elementId, variant: 'FULL', gx, gy, layer, status: 'pile', slotIndex: null });
/** 一组牌里被压的 tileId(移除集 removed) */
const blockedIds = (tiles, removed = new Set()) => {
  const index = buildOcclusionIndex(tiles.filter(t => t.status === 'pile'));
  return tiles.filter(t => t.status === 'pile' && blockedAfter(index, t.tileId, removed)).map(t => t.tileId).sort((a, b) => a - b);
};
/** [elementId, gx, gy, layer] 列表 → LevelData(tileId = 下标) */
const level = (w, h, spec) => ({
  board: { w, h },
  elements: [...new Set(spec.map(s => s[0]))].map(e => ({ elementId: e, displayName: e, color: '#fff' })),
  tiles: spec.map(([elementId, gx, gy, layer], i) => ({ elementId, variant: 'FULL', gx, gy, layer, tileId: i })),
});

console.log('— 判定本体(直接建索引)—');
{
  // 一排三张,边贴边
  const row3 = [['A', 0, 2, 0], ['B', 8, 2, 0], ['C', 16, 2, 0]].map(mk);
  check('一排三张:中间那张两侧都被贴 → 不能拿;两端各有一侧空 → 能拿',
    JSON.stringify(blockedIds(row3)) === '[1]');
  const row2 = row3.slice(0, 2);
  check('两张相接:各有一侧空着 → 都能拿', JSON.stringify(blockedIds(row2)) === '[]');
}
{
  // 砖墙错缝(同 test_layout 的摆法):两侧各被两张斜邻牌贴住半边
  const brick = [['T', 8, 12, 0], ['L1', 0, 7, 0], ['L2', 0, 17, 0], ['R1', 16, 7, 0], ['R2', 16, 17, 0]].map(mk);
  check('错缝排布:一侧被两张各贴半边也算被贴;两侧都贴 → 目标不能拿',
    JSON.stringify(blockedIds(brick)) === '[0]');
  check('任一接触:只拿走一侧的两张中的一张,这一侧仍算被贴',
    JSON.stringify(blockedIds(brick, new Set([1]))) === '[0]');
  check('拿走一侧的全部邻牌 → 这一侧空出,目标能拿',
    JSON.stringify(blockedIds(brick, new Set([1, 2]))) === '[]');
}
{
  // 只碰一个点不算:右邻的顶面与目标顶面只在角上相接(纵向重叠 0)
  const corner = [['T', 0, 2, 0], ['R', 8, 12, 0], ['L', -8, 2, 0]].map(mk);
  check('只碰一个点不算:右侧只在角上相接 → 右侧未被贴;只有左侧被贴 → 能拿',
    JSON.stringify(blockedIds(corner)) === '[]');
}
{
  // 侧面不算(设计者明确要求:只有顶面与顶面相邻才计入):
  //   右邻顶面在 y∈[13,23],与目标顶面 y∈[2,12] 不相接;但右邻的侧面(厚 2)占 y∈[11,13],
  //   沿目标右缘贴了 1 unit——这不算
  const sideOnly = [['T', 0, 2, 0], ['R', 8, 13, 0], ['L', -8, 2, 0]].map(mk);
  const index = buildOcclusionIndex(sideOnly);
  const hb = index.horizontalBlockedBy.get(0);
  const touch = index.lateralRelations
    .filter(r => r.left === 0 || r.right === 0)
    .map(r => (r.left === 0 ? 'right' : 'left') + ':' + (r.left === 0 ? r.right : r.left));
  check('侧面不算:右邻只有侧面(厚度)贴到目标顶面的边线 → 不记为贴着',
    JSON.stringify(touch) === '["left:2"]' && hb.right.length === 0, JSON.stringify(touch) + ' / ' + JSON.stringify(hb));
  check('侧面不算:目标只有左侧被贴 → 能拿', JSON.stringify(blockedIds(sideOnly)) === '[]');
}
{
  // 同列不算 / 跨层不算
  const sameCol = [['T', 0, 2, 0], ['U', 0, 12, 0], ['L', -8, 2, 0]].map(mk);
  check('同列(gx 相同)不算:上下的牌不贴左右', JSON.stringify(blockedIds(sameCol)) === '[]');
  const crossLayer = [['T', 0, 2, 0], ['R', 8, 2, 1], ['L', -8, 2, 0]].map(mk);
  check('跨层不算:上一层的牌贴着右侧,不计入侧向(仍按覆盖规则)', JSON.stringify(blockedIds(crossLayer)) === '[]');
}
{
  // 很短的接触也算(「任一接触」的如实结果;若日后要设最小接触长度,改这里)
  //   T(0)@(0,1) 顶面 y∈[1,11];L(1)@(-7,10) 右缘 x=1 落在 T 的横向范围内,纵向重叠 [10,11] = 1 unit
  const tiny = [['T', 0, 1, 1], ['L', -7, 10, 1], ['R', 7, 10, 1]].map(mk);
  check('任一接触:只贴 1 unit 长也算被贴;两侧各贴 1 unit → 不能拿',
    JSON.stringify(blockedIds(tiny)) === '[0]');
}
{
  // 不在牌堆上的牌不贴人(computeOcclusion 可传入含槽内 / 已消牌的全量数组)
  const row3 = [['A', 0, 2, 0], ['B', 8, 2, 0], ['C', 16, 2, 0]].map(mk);
  row3[0].status = 'slot';
  const d = computeOcclusion(row3);
  check('已入槽的牌不再贴人:左端那张入槽后,中间那张左侧空出 → 能拿',
    d.get(1).blocked === false && d.get(1).clickable === true);
}
{
  // 规则开关
  const row4 = [['A', 0, 2, 0], ['B', 8, 2, 0], ['C', 16, 2, 0], ['D', 24, 2, 0]].map(mk);
  RULES.lateralBlock = false;
  const off = JSON.stringify(blockedIds(row4));
  RULES.lateralBlock = true;
  check('规则关闭 = v3 行为:一排四张全都能拿', off === '[]');
  const indexOn = buildOcclusionIndex(row4);              // 建索引时:开
  RULES.lateralBlock = false;
  const indexOff = buildOcclusionIndex(row4);             // 建索引时:关
  RULES.lateralBlock = true;
  check('被压判定按建索引时的规则走:开时建的索引仍挡,关时建的索引不挡',
    blockedAfter(indexOn, 1, new Set()) === true && blockedAfter(indexOff, 1, new Set()) === false);
  check('依赖名单语义(v4.1 关系中心,2026-11-30 设计者确认 cover 不记横向):'
    + 'coverBlocking / coverBlockedBy 纯覆盖(平铺一排互不压,两份索引都不含横向);'
    + '横向名单 horizontalBlocking / horizontalBlockedBy 恒建(纯几何,与开关无关)',
    indexOn.coverBlocking.get(0).indexOf(1) < 0 && indexOff.coverBlocking.get(0).indexOf(1) < 0
    && indexOn.coverBlockedBy.get(0).indexOf(1) < 0
    && indexOn.horizontalBlocking.get(1).left.indexOf(0) >= 0
    && indexOn.horizontalBlockedBy.get(0).right.indexOf(1) >= 0
    && indexOff.horizontalBlocking.get(1).left.indexOf(0) >= 0);
  check('关系列表(v4.1):一排四张恰有 3 条横向关系,相邻角色正确',
    indexOn.lateralRelations.length === 3
    && JSON.stringify(indexOn.lateralRelations[0]) === JSON.stringify({ left: 0, right: 1, start: 2, end: 12 }));
  check('消费方按 lateralOn 决定是否并入侧向依赖:开时「拿走左端 → 右邻解锁」由并集驱动'
    + '(端到端见下方 Board 段);关时不并入(行为同 v3)',
    indexOn.lateralOn === true && indexOff.lateralOn === false);
}

console.log('— Board 端到端 —');
{
  const row4 = level(64, 14, [['A', 0, 2, 0], ['B', 8, 2, 0], ['C', 16, 2, 0], ['D', 24, 2, 0]]);
  const b = new Board(row4);
  const click = () => b.clickableTiles().map(t => t.tileId).join(',');
  const ok0 = click() === '0,3';
  const rejected = b.pick(1);
  check('开局只有两端能拿;拿中间被贴住的牌 → 被拒(not_clickable),牌堆不变',
    ok0 && rejected.ok === false && rejected.reason === 'not_clickable' && b.slotCount() === 0);
  b.pick(0);
  check('拿走左端后,它右边那张的左侧空出 → 解锁(增量重算跟上了侧向邻牌)',
    click() === '1,3' && b.getDerived(1).blocked === false);
  b.pick(3);
  check('再拿走右端 → 剩下两张都能拿', click() === '1,2');
}
{
  const brick = level(64, 40, [['T', 8, 12, 0], ['L1', 0, 7, 0], ['L2', 0, 17, 0], ['R1', 16, 7, 0], ['R2', 16, 17, 0]]);
  const b = new Board(brick);
  const f0 = b.lateralBlockersOf(0);
  check('lateralBlockersOf:两侧的邻牌各自列出(供视觉反馈)',
    JSON.stringify(f0) === '{"left":[1,2],"right":[3,4]}', JSON.stringify(f0));
  b.pick(1);                                               // L1:右侧被贴、左侧空 → 能拿
  check('邻牌入槽后不再列为贴着者', JSON.stringify(b.lateralBlockersOf(0)) === '{"left":[2],"right":[3,4]}');
  RULES.lateralBlock = false;
  const bOff = new Board(brick);
  const off = JSON.stringify(bOff.lateralBlockersOf(0));
  RULES.lateralBlock = true;
  check('规则关闭时 lateralBlockersOf 仍给出几何上的贴着者(纯几何,与开关无关)', off === '{"left":[1,2],"right":[3,4]}');
}
{
  // 视觉反馈的契约(GameController.flashLateralBlockers 靠它决定闪哪些牌):
  //   两侧都还有贴着者的牌 ⇒ 点它必被拒(not_clickable,控制器据此触发红闪);
  //   贴着者都还在牌堆上(有节点可闪)。红闪动画本身(cc)由编辑器实跑验收
  const els = Array.from({ length: 14 }, (_, i) => ({ elementId: 'u' + (i + 1), displayName: '', color: '#fff' }));
  const b = new Board(buildFilledLevel(LAYOUT.board, LAYOUT.tiles, { elements: els, seed: 1000 }));
  let bothSides = 0, bad = 0;
  for (const t of b.allTiles()) {
    const lat = b.lateralBlockersOf(t.tileId);
    if (!(lat.left.length > 0 && lat.right.length > 0)) continue;
    bothSides++;
    if (b.pick(t.tileId).ok) bad++;                                             // 被拒才是对的(被拒不改状态)
    if ([...lat.left, ...lat.right].some(id => b.getTile(id).status !== 'pile')) bad++;
  }
  check(`视觉反馈契约:整套 70 张里两侧都被贴的 ${bothSides} 张牌,点它必被拒、贴着者都在牌堆上`,
    bothSides > 0 && bad === 0, `异常 ${bad}`);
}

console.log('— 性质 —');
{
  // 侧向贴着必是一左一右(gx 严格更小 / 更大)⇒ 任一层的牌里 gx 最小的那张左侧必空,
  // 不存在「一圈牌互相贴死、永远拿不了」的结构
  let bad = 0, layers = 0;
  const look = b => {
    const byLayer = new Map();
    for (const t of b.allTiles()) {
      if (t.status !== 'pile') continue;
      const arr = byLayer.get(t.layer) ?? [];
      arr.push(t);
      byLayer.set(t.layer, arr);
    }
    for (const arr of byLayer.values()) {
      layers++;
      const leftmost = arr.reduce((m, t) => (t.gx < m.gx ? t : m), arr[0]);
      if (b.lateralBlockersOf(leftmost.tileId).left.length !== 0) bad++;
    }
  };
  const els = Array.from({ length: 14 }, (_, i) => ({ elementId: 'u' + (i + 1), displayName: '', color: '#fff' }));
  for (let seed = 0; seed < 6; seed++) look(new Board(buildFilledLevel(LAYOUT.board, LAYOUT.tiles, { elements: els, seed: 1000 + seed })));
  let built = 0;
  for (let seed = 1; seed < 12 && built < 4; seed++) {
    let gen;
    try { gen = generateLayout({ board: { w: 88, h: 80 }, layers: 4, fillMode: 'capacity', step: { x: 4, y: 5 }, mask: 'rect', seed }); }
    catch { continue; }
    look(new Board({ board: { w: 88, h: 80 }, elements: els, tiles: fillSlots(gen.slots, { elements: els, seed }) }));
    built++;
  }
  check(`不存在互相贴死的一圈(test_layout 6 盘 + 随机堆叠 ${built} 盘,共 ${layers} 个「层 × 盘」:每层 gx 最小的牌左侧必空)`,
    built > 0 && bad === 0, `违反 ${bad}`);
}
{
  // 代理主观可拿性(v4,2026-11-30 起):感知阶段的出口表按风险偏向推断隐藏贴着者
  // ⇒ 主观可拿 ⊆ 真值可拿(保守方向,差值 = 保守代价,允许 ≥ 0)。
  // 危险方向「主观可拿而真值不可拿」必须为零(逐局面核对;完整版在 tests/perception-lateral)
  const { perceive } = require('../temp/v3check/agent/Perception');
  const { analyze } = require('../temp/v3check/agent/Analysis');
  const truthClickableOf = b => b.clickableTiles().map(t => t.tileId);
  const clone = lv => JSON.parse(JSON.stringify(lv));
  const subjOf = b => {
    const view = perceive(b);
    const an = analyze(view);
    return view.perceived.filter(t => an.clickable.get(t.tileId) === true).map(t => t.tileId);
  };
  let states = 0, dangerous = 0, conservative = 0;
  const els = Array.from({ length: 14 }, (_, i) => ({ elementId: 'u' + (i + 1), displayName: '', color: '#fff' }));
  for (let g = 0; g < 10; g++) {
    const lv = buildFilledLevel(LAYOUT.board, LAYOUT.tiles, { elements: els, seed: 1000 + g });
    const r = runAgent(new Board(clone(lv)), { decision: ladderPolicy() });
    const b = new Board(clone(lv));
    for (const s of r.steps) {
      const view = perceive(b);
      const an = analyze(view);
      const subj = view.perceived.filter(t => an.clickable.get(t.tileId) === true).map(t => t.tileId);
      const truth = truthClickableOf(b);
      states++;
      if (!subj.every(id => truth.indexOf(id) >= 0)) dangerous++;
      if (truth.some(id => subj.indexOf(id) < 0)) conservative++;
      const p = b.pick(s.chosenTile);
      if (!p.ok) break;
      if (p.paired) { b.eliminate(p.paired[0], p.paired[1]); b.compactSlots(); }
      if (b.isSlotFull() && !b.findSlotPair()) break;
    }
  }
  check(`沿默认梯 ${states} 个局面:主观可拿 ⊆ 真值可拿(危险方向 0;保守代价出现于 ${conservative} 个局面)`,
    states > 0 && dangerous === 0, `危险方向违反 ${dangerous}`);
}
{
  // 求解器 soundness:朴素玩家合法清盘的盘 ⇒ 求解器必 SOLVED,且见证重放清盘(单层盘,v4 下有先后次序)
  const naive = (b, rng) => {
    for (let guard = 0; guard < 200; guard++) {
      if (b.isCleared()) return true;
      const free = b.clickableTiles();
      if (free.length === 0) return false;
      const slotEls = new Set(b.slotTiles().map(t => t.elementId));
      const pick1 = arr => arr[Math.floor(rng() * arr.length)];
      const closes = free.filter(t => slotEls.has(t.elementId));
      let choice;
      if (closes.length) choice = pick1(closes);
      else {
        const byEl = new Map();
        for (const t of free) byEl.set(t.elementId, (byEl.get(t.elementId) ?? []).concat(t));
        const pairs = [...byEl.values()].filter(a => a.length >= 2);
        choice = pairs.length ? pick1(pick1(pairs)) : pick1(free);
      }
      const r = b.pick(choice.tileId);
      if (!r.ok) return false;
      if (r.paired) { b.eliminate(r.paired[0], r.paired[1]); b.compactSlots(); }
      if (b.isSlotFull() && !b.findSlotPair()) return false;
    }
    return false;
  };
  const one = LAYOUT.tiles.filter(t => t.layer === 1);
  const els = Array.from({ length: 14 }, (_, i) => ({ elementId: 'u' + (i + 1), displayName: '', color: '#fff' }));
  const b0 = new Board(buildFilledLevel(LAYOUT.board, one, { elements: els, seed: 1000 }));
  const freeOn = b0.clickableTiles().length;
  RULES.lateralBlock = false;
  const freeOff = new Board(buildFilledLevel(LAYOUT.board, one, { elements: els, seed: 1000 })).clickableTiles().length;
  RULES.lateralBlock = true;
  check(`单层盘不再是全明牌:第 1 层 ${one.length} 张,开局能拿 ${freeOn} 张(规则关闭时 ${freeOff} 张)`,
    freeOn < freeOff && freeOff === one.length);
  let cleared = 0, bad = 0;
  for (let g = 0; g < 12 && cleared < 6; g++) {
    const lv = buildFilledLevel(LAYOUT.board, one, { elements: els, seed: 1000 + g });
    if (!naive(new Board(JSON.parse(JSON.stringify(lv))), lcg(7000 + g))) continue;
    cleared++;
    const s = solvePile(new Board(JSON.parse(JSON.stringify(lv))).allTiles(), { maxNodes: 2000000 });
    if (s.status !== 'solved') { bad++; continue; }
    const b = new Board(JSON.parse(JSON.stringify(lv)));
    for (const id of s.witness) {
      const r = b.pick(id);
      if (!r.ok) { bad++; break; }
      if (r.paired) { b.eliminate(r.paired[0], r.paired[1]); b.compactSlots(); }
    }
    if (!b.isCleared()) bad++;
  }
  check(`求解器 soundness:朴素玩家合法清盘的 ${cleared} 盘单层盘,求解器全部 SOLVED 且见证重放清盘`,
    cleared > 0 && bad === 0, `异常 ${bad}`);
}

console.log(`\n结果:${pass} 通过,${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
