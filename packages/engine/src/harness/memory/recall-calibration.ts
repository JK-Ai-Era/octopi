/**
 * 召回地板校准 — 无关查询集对活语料取「最佳分」分位数（OP-RECALL-1 P2）
 *
 * 根因（arch/recall-relevance-gate.md §1）：余弦相似度的无关对分数带是
 * (embedding 模型几何 × 语料构成/规模) 的属性，固定常量地板在任意模型上都只是
 * 「恰好没出事」。校准把地板变成**测出来的部署属性**：对内置无关题库逐条求
 * 「与活语料的最大余弦」，取 P95 为地板——无关查询约 1/20 过门（再经质量门更低）。
 *
 * 成本结构：题库查询嵌入**按向量空间签名缓存**（`recall_calibration_queries`），
 * 语料增长触发的重算是纯本地点积，零嵌入 API 调用；只有换签名才重新嵌入题库。
 *
 * 只校准 null 侧（控 FP）；正例侧召回由锚点旁路 + 显式搜索 + 遥测保障（已知
 * give-up，见规格 §4）。
 *
 * @module harness/memory/recall-calibration
 */

/** 内置无关题库版本号（题库变更必须升版，否则沿用旧缓存） */
export const BUNDLED_QUERY_SET_VERSION = 'builtin-v1';

/** 校准地板夹逼区间（过界值说明题库退化或模型极端各向异性，留痕但不采用原值） */
export const CALIBRATED_FLOOR_MIN = 0.05;
export const CALIBRATED_FLOOR_MAX = 0.95;

/** 校准样本下限：样本不足的分位数不作数 */
export const MIN_CALIBRATION_SAMPLES = 30;

/** 惰性重试退避：校准失败（如 embedding 故障期）后多久才允许再试，防每检索重打题库 */
export const CALIBRATION_RETRY_BACKOFF_MS = 600_000;

/** 校准默认参数（部署可经 `memory.retrieval.calibration` 覆盖） */
export const DEFAULT_CALIBRATION_QUANTILE = 0.95;
export const DEFAULT_CALIBRATION_MIN_CORPUS = 20;
export const DEFAULT_CALIBRATION_MAX_AGE_DAYS = 14;
export const DEFAULT_CALIBRATION_SIZE_RATIO = 1.5;

/**
 * 解析题库来源：内置题库或部署侧自定义列表。
 *
 * 自定义列表的版本号取内容哈希（FNV-1a）——列表变了缓存自然失效。
 *
 * @param querySet - `'bundled'` 或自定义问题列表
 * @returns 题库版本号与问题列表
 */
export function resolveQuerySet(querySet?: 'bundled' | string[]): {
  version: string;
  queries: readonly string[];
} {
  // 空列表走内置（绕过 schema 直调 API 时不产出 0 题校准）
  if (!querySet || querySet === 'bundled' || querySet.length === 0) {
    return { version: BUNDLED_QUERY_SET_VERSION, queries: BUNDLED_IRRELEVANT_QUERIES };
  }
  const normalized = querySet.map((q) => q.trim()).filter(Boolean);
  if (normalized.length === 0) {
    return { version: BUNDLED_QUERY_SET_VERSION, queries: BUNDLED_IRRELEVANT_QUERIES };
  }
  const joined = normalized.join('\u0000');
  let hash = 0x811c9dc5;
  for (let i = 0; i < joined.length; i++) {
    hash ^= joined.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return { version: `custom-${hash.toString(16)}`, queries: normalized };
}

/**
 * 内置无关题库：跨域自然疑问句（体育/地理/历史/科学/生活/文艺……），
 * 中英混合以贴近真实查询风格。与任何部署语料都应无关——只测分数不读语料。
 */
export const BUNDLED_IRRELEVANT_QUERIES: readonly string[] = [
  '谁赢了 1998 年世界杯？',
  'What year did the Berlin Wall fall?',
  '澳大利亚的首都是哪里？',
  'What is the chemical symbol for gold?',
  '世界上最长的河流是哪条？',
  'How many strings does a standard guitar have?',
  '蒙娜丽莎是谁画的？',
  'What is the boiling point of water at sea level in Celsius?',
  '地球上有几个大洲？',
  'Who wrote Romeo and Juliet?',
  '长江有多长？',
  'What is the tallest mountain in the world?',
  '京剧起源于哪个朝代？',
  'How many players are on a soccer team on the field?',
  '太阳系哪颗行星最大？',
  'What year did World War II end?',
  '端午节吃什么传统食物？',
  'What is the largest ocean on Earth?',
  '诺贝尔奖有哪些奖项类别？',
  'Who discovered penicillin?',
  '月球离地球大约多远？',
  'What is the freezing point of water in Fahrenheit?',
  '莎士比亚是哪国人？',
  'How many bones are there in an adult human body?',
  '世界上最大的沙漠是哪个？',
  'What is the speed of light in vacuum?',
  '饺子是哪个国家的传统食物？',
  'Who painted the Starry Night?',
  '黄河发源于哪个省？',
  'What is the smallest prime number?',
  '奥运会几年举办一次？',
  'What planet is known as the Red Planet?',
  '长城始建于哪个朝代？',
  'How many keys does a standard piano have?',
  '空气中含量最多的气体是什么？',
  'Who was the first person to walk on the Moon?',
  '中秋节和哪个传说有关？',
  'What is the capital of Canada?',
  'DNA 的双螺旋结构是谁提出的？',
  'How many minutes are in a day?',
  '世界上人口最多的国家是哪个？',
  'What is the hardest natural material?',
  '唐诗《静夜思》的作者是谁？',
  'Which gas do plants absorb during photosynthesis?',
  '马拉松全程是多少公里？',
  'What is the capital of Japan?',
  '指南针是中国古代四大发明之一吗？',
  'How many colors are in a rainbow?',
  '世界上最高的建筑是哪座？',
  'What is the chemical formula for salt?',
  '孙悟空是哪部小说的人物？',
  'How far is the Sun from the Earth on average?',
  '国际象棋棋盘有多少个格子？',
  'What is the currency of the United Kingdom?',
  '哪位科学家提出了相对论？',
  'How many days are in a leap year?',
  '世界上最大的岛屿是哪个？',
  'What is the freezing point of alcohol in Celsius?',
  '包子里通常包什么馅？',
  'Who wrote the novel Pride and Prejudice?',
  '赤道穿过哪个大洲？',
  'What is the largest planet in the solar system?',
  '重阳节有哪些习俗？',
  'How many players are on a basketball team on the court?',
  '世界上第一台计算机叫什么名字？',
  'What is the main ingredient of traditional sushi rice?',
  '泰山位于中国哪个省？',
  'What is the boiling point of oil used for deep frying roughly?',
  '哪一年人类首次登月？',
  'How many continents does Antarctica count as?',
  '世界最深的海沟是哪条？',
  'What is the capital of France?',
  '算盘是哪个国家发明的？',
  'How many hours are in a week?',
  '世界上使用人数最多的语言是什么？',
  'What is the chemical symbol for oxygen?',
  '《红楼梦》的作者是谁？',
  'Which animal is known as the king of the jungle?',
  '一年有多少个节气？',
  'What is the distance around a circle called?',
  '世界上最小的国家是哪个？',
  'Who wrote Hamlet?',
  '饺子皮通常是用什么做的？',
  'What is the freezing point of nitrogen in Celsius?',
  '哪条河流流经巴黎？',
  'How many players are on a baseball team on the field?',
  '世界上最大的哺乳动物是什么？',
  'What is the capital of Italy?',
  '造纸术是谁改进的？',
  'How many degrees are in a right angle?',
  '世界最高峰珠穆朗玛峰有多高？',
  'What is the chemical symbol for silver?',
  '哪位画家画了向日葵？',
  'How many months have 31 days?',
  '世界上最大的珊瑚礁群是哪个？',
  'What is the capital of Brazil?',
  '京剧的四种主要角色行当是什么？',
  'How many players are on a volleyball team on the court?',
  '世界上第一辆汽车是谁发明的？',
  'What is the pH value of pure water?',
  '端午节划的船叫什么？',
  'Which planet is closest to the Sun?',
  '中国的国庆节是哪一天？',
  'How many squares are on a chessboard?',
  '世界上最高的瀑布是哪条？',
  'What is the capital of Germany?',
  '活字印刷术是谁发明的？',
  'How many strings does a violin have?',
  '世界上最大的花是什么？',
  'What is the chemical symbol for iron?',
  '哪座城市被称为雾都？',
  'How many players are on a hockey team on the ice?',
  '世界上最大的盆地是哪个？',
  'What is the capital of Spain?',
  '火药是中国古代四大发明之一吗？',
  'How many sides does a hexagon have?',
  '世界上最长的城墙是哪座？',
  'What is the freezing point of mercury in Celsius?',
  '哪个国家的国旗上有枫叶？',
  'How many teeth does an adult human typically have?',
  '世界上最大的半岛是哪个？',
  'What is the capital of Russia?',
  '哪位科学家发明了电灯泡？',
  'How many minutes are in a year?',
  '世界上流经国家最多的河流是哪条？',
  'What is the chemical symbol for sodium?',
  '《西游记》共有多少回？',
  'Which bird is known for mimicking human speech?',
  '清明节有哪些传统活动？',
  'What is the area of a rectangle formula?',
  '世界上最大的淡水湖是哪个？',
  'What is the capital of Egypt?',
  '哪位航海家完成了首次环球航行？',
  'How many players are on a rugby team?',
  '世界上最大的体育场是哪座？',
  'What is the chemical symbol for potassium?',
  '牛郎织女的传说和哪个节日有关？',
  'How many planets are in the solar system?',
  '世界上最热的沙漠是哪个？',
  'What is the capital of India?',
  '哪个乐器被称为乐器之王？',
  'How many legs does a spider have?',
  '世界上落差最大的瀑布是哪条？',
  'What is the chemical symbol for helium?',
  '腊八节喝什么粥？',
  'How many hearts does an octopus have?',
  '世界上最长的山脉是哪条？',
  'What is the capital of Thailand?',
  '哪位科学家提出了万有引力定律？',
  'How many seconds are in an hour?',
  '世界上最大的瀑布群是哪个？',
];

/**
 * 分位数（nearest-rank，升序样本）。
 *
 * @param sorted - 升序样本
 * @param q - 分位 [0,1]
 * @returns 该分位的样本值；空样本返回 0
 */
export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const clamped = Math.min(1, Math.max(0, q));
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(clamped * sorted.length) - 1));
  return sorted[idx];
}

/** 校准结果统计 */
export interface FloorStats {
  floor: number;
  p99: number;
  mean: number;
  sampleCount: number;
}

/**
 * 由「每条无关查询对语料的最佳分」样本计算地板。
 *
 * @param bestScores - 各无关查询的 max cosine 样本（无需预排序）
 * @param quant - 分位（默认 0.95）
 * @returns 夹逼后的地板与统计；样本不足返回 null（不写校准记录）
 */
export function computeFloorFromScores(
  bestScores: readonly number[],
  quant = 0.95,
): FloorStats | null {
  if (bestScores.length < MIN_CALIBRATION_SAMPLES) return null;
  const sorted = [...bestScores].sort((a, b) => a - b);
  const raw = quantile(sorted, quant);
  const floor = Math.min(CALIBRATED_FLOOR_MAX, Math.max(CALIBRATED_FLOOR_MIN, raw));
  const mean = sorted.reduce((s, v) => s + v, 0) / sorted.length;
  return {
    floor,
    p99: quantile(sorted, 0.99),
    mean,
    sampleCount: sorted.length,
  };
}

/** 校准记录（持久化形态由 store 侧表结构承载） */
export interface RecallFloorCalibration {
  signature: string;
  querySetVersion: string;
  corpusSize: number;
  quantile: number;
  floor: number;
  p99: number;
  mean: number;
  sampleCount: number;
  computedAt: number;
}

/** 陈旧判定触发器（任一满足即重算） */
export type StaleReason = 'missing' | 'signature' | 'query_set' | 'quantile' | 'size' | 'age';

/**
 * 校准是否陈旧（换签名 / 换题库 / 换分位 / 语料变化 ≥ sizeChangeRatio / 超 maxAgeDays）。
 *
 * @param record - 现有校准记录；null = 缺失
 * @param ctx - 当前签名、题库版本、分位、活语料规模、时间与触发参数
 */
export function isCalibrationStale(
  record: RecallFloorCalibration | null | undefined,
  ctx: {
    signature: string | null;
    querySetVersion: string;
    quantile: number;
    corpusSize: number;
    now: number;
    maxAgeDays: number;
    sizeChangeRatio: number;
  },
): { stale: boolean; reason?: StaleReason } {
  if (!record) return { stale: true, reason: 'missing' };
  if (record.signature !== (ctx.signature ?? '')) return { stale: true, reason: 'signature' };
  if (record.querySetVersion !== ctx.querySetVersion) return { stale: true, reason: 'query_set' };
  // 改分位（0.95 → 0.99）必须重测：旧记录的地板是按旧分位算的，静默沿用=配置被忽略
  if (record.quantile !== ctx.quantile) return { stale: true, reason: 'quantile' };
  const base = Math.max(1, record.corpusSize);
  const ratio = ctx.corpusSize > record.corpusSize ? ctx.corpusSize / base : base / Math.max(1, ctx.corpusSize);
  if (ratio >= ctx.sizeChangeRatio) return { stale: true, reason: 'size' };
  if (ctx.now - record.computedAt >= ctx.maxAgeDays * 86_400_000) return { stale: true, reason: 'age' };
  return { stale: false };
}

/**
 * 地板解析链（唯一解析点）：显式 query > 显式 config > 校准值 > fallback。
 *
 * 人的显式配置永远压过校准——校准只填「没人配置」的空（含配错的自由）。
 *
 * @param queryMin - MemoryQuery.minSimilarity（显式）
 * @param configMin - store 配置 minSimilarity（显式）
 * @param calibratedMin - 当前签名的校准地板（无校准时 undefined）
 * @param fallback - 兜底常量（DEFAULT_MIN_SIMILARITY）
 */
export function resolveMinSimilarity(
  queryMin: number | undefined,
  configMin: number | undefined,
  calibratedMin: number | undefined,
  fallback: number,
): number {
  return queryMin ?? configMin ?? calibratedMin ?? fallback;
}
