// ============================================================================
// perception-lateral.test.js — 感知阶段的侧向出口表(v4)回归(node 直跑,不依赖 cc)
//
// 出口表(2026-11-30 设计者裁定):RULES.lateralBlock 开启时,感知阶段为每张
// 看得见的牌记录左右两侧的状态——空 / 被哪些看得见的牌贴着 / 推断有一张看不见
// 的牌贴着。推断口径(风险偏向):一侧的候选邻位(同层、贴着这一侧、不与任何
// 看得见的同层牌重叠、在板面内)上方只要存在被上层牌遮挡的情况,就认定那里
// 有一张看不见的侧向遮挡牌。遮挡关系的真值不随感知域变化;出口表只是代理
// 对不完整信息的判定。
//
// 覆盖:
//   · 出口表本体:合成盘逐条钉住(可见贴着者 / 隐藏推断 / 候选邻位的排除条件)
//   · 主观可拿性 = 未被压 且 至少一侧空;方向性定理:主观可拿 ⊆ 真值可拿
//     (开局 + 沿默认梯逐局面,含上下层对齐叠放的合成盘——旧口径下会误判的形态)
//   · 单层盘:无上层牌 → 无推断,主观可拿 = 真值可拿
//   · 规则关闭:不产出出口表,行为同 v3
//
// 编译:
//   npx -y -p typescript@5.4.5 tsc assets/scripts/core/*.ts \
//     assets/scripts/agent/Perception.ts assets/scripts/agent/Analysis.ts \
//     assets/scripts/agent/Ladder.ts assets/scripts/agent/Runner.ts \
//     --rootDir assets/scripts --outDir temp/v3check \
//     --module commonjs --target es2019 --skipLibCheck --esModuleInterop
//   node tests/perception-lateral.test.js
// ============================================================================

const LAYOUT = require('../assets/data/layouts/test_layout.json');
const { Board } = require('../temp/v3check/core/Board');
const { RULES } = require('../temp/v3check/core/tile');
const { buildLevel, lcg } = require('../temp/v3check/core/LevelBuilder');
const { buildFilledLevel } = require('../temp/v3check/core/RandomFill');
const { buildMahjongElements } = require('../temp/v3check/core/MahjongSet');
const { perceive } = require('../temp/v3check/agent/Perception');
const { analyze } = require('../temp/v3check/agent/Analysis');
const { runAgent } = require('../temp/v3check/agent/Runner');
const { ladderPolicy } = require('../temp/v3check/agent/Ladder');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}  ${detail ?? ''}`); }
}
if (!RULES.lateralBlock) { console.error('前置失败:RULES.lateralBlock 应默认开启'); process.exit(2); }

const mkEls = n => Array.from({ length: n }, (_, i) =>
  ({ elementId: 'u' + (i + 1), displayName: '元素' + (i + 1), color: '#fff' }));
const pyramid = seed => buildLevel({
  pattern: { kind: 'pyramid', cols: 5, rows: 5, layers: 4 },
  elements: buildMahjongElements(), pairsPerElement: 1, seed,
});
const levelFrom = spec => {
  const ids = [...new Set(spec.map(s => s[0]))];
  return {
    board: { w: 96, h: 40 },
    elements: ids.map(e => ({ elementId: e, displayName: e, color: '#fff' })),
    tiles: spec.map(([elementId, gx, gy, layer], i) => ({ elementId, variant: 'FULL', gx, gy, layer, tileId: i })),
  };
};
const clone = lv => JSON.parse(JSON.stringify(lv));

/** 主观可拿的 tileId 升序(代理自己的感知 + 分析) */
const subjectiveClickable = b => {
  const view = perceive(b);
  const an = analyze(view);
  return view.perceived.filter(t => an.clickable.get(t.tileId) === true).map(t => t.tileId);
};
/** 真值可拿的 tileId 升序 */
const truthClickable = b => b.clickableTiles().map(t => t.tileId);
const sameIds = (a, b) => JSON.stringify(a) === JSON.stringify(b);

console.log('— 出口表本体(单层合成盘)—');
{
  const lv = levelFrom([['A', 0, 2, 0], ['B', 8, 2, 0], ['C', 16, 2, 0]]);
  const b = new Board(lv);
  const view = perceive(b);
  const e1 = view.lateral.get(1);
  check('一排三张:中间那张左右各被端牌贴着,无推断的隐藏(单层无上层牌)',
    sameIds(e1.left.visible, [0]) && sameIds(e1.right.visible, [2])
    && e1.left.hidden.length === 0 && e1.right.hidden.length === 0);
  const e0 = view.lateral.get(0);
  check('左端:左侧为空(无可见、无推断),右侧被贴 → 能拿',
    e0.left.visible.length === 0 && e0.left.hidden.length === 0
    && e0.right.visible.length === 1
    && sameIds(subjectiveClickable(b), truthClickable(b)));
}
{
  // 候选邻位的排除:左端再往左的位置(gx = -8)在板面外,不推断隐藏
  const lv = levelFrom([['A', 0, 2, 0], ['B', 8, 2, 0], ['P', 8, 12, 1]]);
  const b = new Board(lv);
  const view = perceive(b);
  const e0 = view.lateral.get(0);
  check('板面外不作为候选邻位:左端左侧为空(尽管右上方有牌可盖到板外)',
    e0.left.hidden.length === 0 && e0.left.visible.length === 0);
}

console.log('— 对齐叠放合成盘(旧口径会误判的形态)—');
{
  // 第 0 层一排 A(0) L(8) H(16);第 1 层 P 与 H 对齐 → H 完全看不见
  // 真值:L 左被 A 贴、右被 H(看不见)贴 → 不可拿。旧口径(只看可见贴着者)会以为 L 右侧空着
  const lv = levelFrom([['A', 0, 2, 0], ['L', 8, 2, 0], ['H', 16, 2, 0], ['P', 16, 2, 1], ['Z', 0, 12, 0], ['W', 32, 2, 0]]);
  const b = new Board(lv);
  const view = perceive(b);
  const eL = view.lateral.get(1);
  check('出口表:L 的右侧没有看得见的贴着者,但推断有看不见的(候选邻位上方有覆盖)',
    eL.right.visible.length === 0 && eL.right.hidden.length > 0
    && eL.left.visible.length === 1);
  const subj = subjectiveClickable(b);
  const truth = truthClickable(b);
  check('主观可拿 ⊆ 真值可拿,且 L 被正确挡住(旧口径下 L 被误判为能拿)',
    subj.every(id => truth.indexOf(id) >= 0) && subj.indexOf(1) < 0 && truth.indexOf(1) < 0
    && subj.indexOf(0) >= 0);
  const r = runAgent(new Board(clone(lv)), { decision: ctx => {
    const t = ctx.clickable.find(x => x.tileId === 1) ?? ctx.clickable[0];
    return { action: { type: 'pick', tileId: t.tileId }, reason: { rule: 'forced' }, expectation: { pairCompletes: false, slotAfter: 0, exposes: [], confidence: 'guess', forecast: { removed: -1, clickable: [], nonClickable: [], activationSum: 0, nearCount: 0 } } };
  } });
  // 旧口径的 bug 形态:第 1 手就尝试拿 L(看似能拿、实被看不见的 H 贴住),被拒后整局
  // 以 no_clickable 结束(picks = 1)。新口径:L 在两侧都被挡时不进主观可拿集;A 被拿走
  // 后左侧清空、P 入槽后右侧的 H 露面成为可见贴着者——L 只在真可拿之后才会被拿。
  // 断言:每一步拿的都是真可拿的牌(重放零被拒),且整局走满(本盘 8 张全可被拿过)
  const replay = new Board(clone(lv));
  let legal = true;
  for (const s of r.steps) {
    const p = replay.pick(s.chosenTile);
    if (!p.ok) { legal = false; break; }
    if (p.paired) { replay.eliminate(p.paired[0], p.paired[1]); replay.compactSlots(); }
  }
  check('强制策略:每一步拿的都是真可拿的牌(旧形态:第 1 手尝试 L 被拒,1 手即中断)',
    legal && r.picks === 4 && r.outcome === 'slot_full', `legal=${legal} picks=${r.picks} outcome=${r.outcome}`);
}

console.log('— 真实布局:方向性定理与推断开火 —');
{
  const b = new Board(pyramid(42));
  const view = perceive(b);
  const withHidden = [...view.lateral].filter(([, s]) => s.left.hidden.length + s.right.hidden.length > 0).length;
  const subj = subjectiveClickable(b);
  const truth = truthClickable(b);
  check(`金字塔开局:出口表在 ${withHidden} 张牌上推断出隐藏贴着者(规则确实开火)`, withHidden > 0);
  check('金字塔开局:主观可拿 ⊆ 真值可拿',
    subj.every(id => truth.indexOf(id) >= 0), `主观 ${JSON.stringify(subj)} 真值 ${JSON.stringify(truth)}`);
}
{
  const b = new Board(buildFilledLevel(LAYOUT.board, LAYOUT.tiles, { elements: mkEls(14), seed: 1000 }));
  const subj = subjectiveClickable(b);
  const truth = truthClickable(b);
  check('test_layout 开局:主观可拿 ⊆ 真值可拿',
    subj.every(id => truth.indexOf(id) >= 0), `主观 ${JSON.stringify(subj)} 真值 ${JSON.stringify(truth)}`);
}
{
  // 沿默认梯逐局面核对(test_layout 8 局;方向性:主观可拿 ⊆ 真值可拿)
  let states = 0, bad = 0, conservative = 0;
  for (let g = 0; g < 8; g++) {
    const lv = buildFilledLevel(LAYOUT.board, LAYOUT.tiles, { elements: mkEls(14), seed: 1000 + g });
    const r = runAgent(new Board(clone(lv)), { decision: ladderPolicy() });
    const b = new Board(clone(lv));
    for (const s of r.steps) {
      const subj = subjectiveClickable(b);
      const truth = truthClickable(b);
      states++;
      if (!subj.every(id => truth.indexOf(id) >= 0)) bad++;
      if (truth.some(id => subj.indexOf(id) < 0)) conservative++;
      const p = b.pick(s.chosenTile);
      if (!p.ok) break;
      if (p.paired) { b.eliminate(p.paired[0], p.paired[1]); b.compactSlots(); }
      if (b.isSlotFull() && !b.findSlotPair()) break;
    }
  }
  check(`沿默认梯 ${states} 个局面(test_layout 8 局):主观可拿 ⊆ 真值可拿零违反;保守代价出现于 ${conservative} 个局面`,
    states > 0 && bad === 0, `违反 ${bad}`);
}

console.log('— 单层盘:无上层牌 → 无推断,主观 = 真值 —');
{
  const one = LAYOUT.tiles.filter(t => t.layer === 1);
  const lv = buildFilledLevel(LAYOUT.board, one, { elements: mkEls(9), seed: 1000 });
  const b = new Board(lv);
  const view = perceive(b);
  const anyHidden = [...view.lateral.values()].some(s => s.left.hidden.length + s.right.hidden.length > 0);
  check('单层盘:出口表无任何推断的隐藏贴着者;主观可拿 = 真值可拿',
    !anyHidden && sameIds(subjectiveClickable(b), truthClickable(b)));
}

console.log('— 规则关闭 = v3 行为 —');
{
  const lv = pyramid(42);
  RULES.lateralBlock = false;
  const b = new Board(lv);
  const view = perceive(b);
  const noTable = view.lateral === undefined;
  const subj = subjectiveClickable(b);
  const truth = truthClickable(b);
  RULES.lateralBlock = true;
  check('规则关闭:不产出出口表;主观可拿与真值一致(此时核心侧向规则也关闭)',
    noTable && sameIds(subj, truth));
}

console.log('— 确定性 —');
{
  const lv = pyramid(42);
  const a = perceive(new Board(clone(lv))).lateral;
  const c = perceive(new Board(clone(lv))).lateral;
  check('同一盘两次感知,出口表逐字节一致', JSON.stringify([...a]) === JSON.stringify([...c]));
}

console.log(`\n结果:${pass} 通过,${fail} 失败`);
process.exit(fail > 0 ? 1 : 0);
