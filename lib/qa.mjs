/**
 * qa.mjs — 封面图出图后自动视觉质检（中文标题盲读 + 角色肢体/结构异常排查）
 *
 * 两层检查，全部采用「先客观枚举/抄写，再由代码判定」防模型顺从先验误放行：
 *   1. verifyTitle  — 盲读主标题逐字抄写 + bad_chars，拦糊字/错字/缺字
 *   2. verifyVisual — 逐根从左到右枚举每个角色的腿/鞋/手臂 + 报明显渲染硬伤，拦多腿（如三条腿/三只鞋）、
 *                     多手臂、脱节悬空肢体、角色意外复制、崩坏乱码等
 *   3. verifyCover  — 统一入口，按需并行跑 Title + Visual，合并判定结果供 gen_cover / server 触发自动重出。
 *
 * 后端路由（resolveQaBackend）：
 *   - 默认优先走火山方舟 Ark（doubao-seed-2-0-pro-260215，thinking=disabled）：与 Seedream 共用同一把
 *     ARK_API_KEY 与 agent 订阅套餐，国内直连 3–5s，实测真实坏图+好图 7/7 全中且 0 误杀；
 *   - 无 ARK_API_KEY（或显式设 QA_PROVIDER=openai）时自动回落 OpenAI（标题 gpt-4o-mini / 视觉 gpt-5.4）。
 *
 * 设计原则：QA 是「加固」，绝不能阻断主流程——任何调用失败/无 key/解析失败
 * 都返回 { ok: true, skipped: true }，让封面照常产出。
 *
 * 环境变量：
 *   QA_PROVIDER      —— ark | openai（不设则有 ARK_API_KEY 优先 ark，否则 openai）
 *   ARK_API_KEY      —— 火山方舟 key（复用 Seedream 订阅）
 *   ARK_ENDPOINT     —— 火山方舟 chat/completions 端点
 *   ARK_QA_MODEL     —— 火山方舟视觉质检模型，默认 doubao-seed-2-0-pro-260215
 *   OPENAI_API_KEY   —— OpenAI key（无 Ark 时回落）
 *   QA_MODEL         —— OpenAI 标题质检模型，默认 gpt-4o-mini
 *   QA_VISUAL_MODEL  —— OpenAI 视觉质检模型，默认 gpt-5.4
 */
import './env.mjs';
import fs from 'node:fs';
import { safeParseJSON } from './llm.mjs';

const OPENAI_TITLE_MODEL = process.env.QA_MODEL || 'gpt-4o-mini';
const OPENAI_VISUAL_MODEL = process.env.QA_VISUAL_MODEL || 'gpt-5.4';
const ARK_QA_MODEL = process.env.ARK_QA_MODEL || 'doubao-seed-2-0-pro-260215';
const DEFAULT_ARK_URL = 'https://ark.cn-beijing.volces.com/api/plan/v3/chat/completions';

// 归一化比较：去掉空格/常见标点、小写化，保留汉字/字母/数字/%（% 属于数字钩子，不能忽略）
function norm(s) {
  return (s || '')
    .toLowerCase()
    .replace(/[\s　]/g, '')
    .replace(/[，。、；：！？·…—\-_,.;:!?'"“”‘’()（）\[\]【】「」]/g, '');
}

function readImageDataUri(imagePath) {
  const buf = fs.readFileSync(imagePath);
  const isPng = buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const mime = isPng ? 'image/png' : 'image/jpeg';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

/**
 * 选择质检视觉后端：优先火山方舟（有 ARK_API_KEY 且未强制 openai），否则回落 OpenAI。
 * opts 支持显式传入 provider / arkKey / apiKey / model（供 server 透传前端 key 及单测）。
 */
export function resolveQaBackend(kind, opts = {}) {
  const forced = (opts.provider || process.env.QA_PROVIDER || '').toLowerCase();
  const arkKey = opts.arkKey !== undefined ? opts.arkKey : process.env.ARK_API_KEY;
  const openaiKey = opts.apiKey !== undefined ? opts.apiKey : process.env.OPENAI_API_KEY;
  const arkUrl = (opts.arkEndpoint || process.env.ARK_ENDPOINT || DEFAULT_ARK_URL).trim();

  const useArk = forced === 'ark' || (forced !== 'openai' && Boolean(arkKey));
  if (useArk) {
    if (!arkKey) return null;
    return {
      provider: 'ark',
      url: arkUrl,
      key: arkKey,
      model: opts.model || ARK_QA_MODEL,
    };
  }
  if (!openaiKey) return null;
  return {
    provider: 'openai',
    url: 'https://api.openai.com/v1/chat/completions',
    key: openaiKey,
    model: opts.model || (kind === 'visual' ? OPENAI_VISUAL_MODEL : OPENAI_TITLE_MODEL),
  };
}

async function callVisionJson(backend, sys, userText, dataUri, maxTokens) {
  const isArk = backend.provider === 'ark';
  const body = {
    model: backend.model,
    messages: [
      { role: 'system', content: sys },
      {
        role: 'user',
        content: [
          { type: 'text', text: userText },
          { type: 'image_url', image_url: isArk ? { url: dataUri } : { url: dataUri, detail: 'high' } },
        ],
      },
    ],
  };

  if (isArk) {
    // 豆包 seed-2-0-pro 默认开深度思考会慢至 30s+，关闭思考后 3-5s 返回且准确度实测 7/7
    body.thinking = { type: 'disabled' };
    body.max_tokens = maxTokens;
    body.temperature = 0;
  } else {
    body.response_format = { type: 'json_object' };
    body.max_completion_tokens = maxTokens;
    if (!backend.model.startsWith('o') && !backend.model.startsWith('gpt-5')) body.temperature = 0;
  }

  const res = await fetch(backend.url, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${backend.key}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    return { error: `${backend.provider} QA API ${res.status}: ${t.slice(0, 120)}` };
  }
  const json = await res.json();
  const content = json.choices?.[0]?.message?.content || '';
  const parsed = safeParseJSON(content);
  if (!parsed) return { error: `${backend.provider} QA 返回无法解析` };
  return { parsed };
}

/** 纯函数：根据标题盲读 JSON 判定标题是否渲染合格（供单元测试直接调用）。 */
export function evaluateTitleReport(parsed, expectedTitle) {
  if (!parsed || typeof parsed.transcript !== 'string') return null;
  const found = parsed.transcript;
  const bad = Array.isArray(parsed.bad_chars) ? parsed.bad_chars.filter((x) => x && x.c) : [];
  const match = norm(found) === norm(expectedTitle);
  const issues = [];
  if (!match) issues.push(`抄写与期望不一致（看到「${found}」）`);
  if (bad.length) issues.push(`字形不规范：${bad.map((x) => `${x.c}${x.note ? `(${x.note})` : ''}`).join('；')}`);
  return { ok: match && !bad.length, foundText: found, issues: issues.join('；') };
}

/** 纯函数：根据画面/肢体枚举 JSON 判定是否存在多肢体或严重渲染硬伤（供单元测试直接调用）。 */
export function evaluateVisualReport(parsed) {
  if (!parsed || (!Array.isArray(parsed.characters) && !Array.isArray(parsed.scene_defects))) return null;
  const chars = Array.isArray(parsed.characters) ? parsed.characters : [];
  const sceneDefects = Array.isArray(parsed.scene_defects)
    ? parsed.scene_defects.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const issues = [];
  for (const c of chars) {
    if (!c || typeof c !== 'object') continue;
    const label = String(c.name || '角色').trim() || '角色';
    const legs = Array.isArray(c.legs_left_to_right) ? c.legs_left_to_right.filter(Boolean) : [];
    const arms = Array.isArray(c.arms_left_to_right) ? c.arms_left_to_right.filter(Boolean) : [];
    const defects = Array.isArray(c.defects) ? c.defects.map((s) => String(s || '').trim()).filter(Boolean) : [];
    if (legs.length > 2) issues.push(`${label}画出 ${legs.length} 条腿`);
    if (arms.length > 2) issues.push(`${label}画出 ${arms.length} 只手臂`);
    for (const d of defects) issues.push(d);
  }
  for (const s of sceneDefects) issues.push(s);
  return {
    ok: issues.length === 0,
    issues: [...new Set(issues)].join('；'),
    characters: chars.map((c) => ({
      name: c?.name || '',
      legs: Array.isArray(c?.legs_left_to_right) ? c.legs_left_to_right.length : 0,
      arms: Array.isArray(c?.arms_left_to_right) ? c.arms_left_to_right.length : 0,
    })),
  };
}

// 返回 { ok, foundText?, issues?, provider?, model?, skipped?, error? }
export async function verifyTitle(imagePath, expectedTitle, opts = {}) {
  const backend = resolveQaBackend('title', opts);
  if (!backend) return { ok: true, skipped: true, error: '无 ARK_API_KEY / OPENAI_API_KEY' };
  if (!expectedTitle) return { ok: true, skipped: true, error: '无 title_text' };

  let dataUri;
  try {
    dataUri = readImageDataUri(imagePath);
  } catch (e) {
    return { ok: true, skipped: true, error: `读图失败: ${e.message}` };
  }

  const sys = '你是公众号封面图的质检员，只看主标题（含中英文混排、数字与符号）的字形有没有「渲染事故」。';
  const userText = `把图中最大的主标题完整逐字抄写下来（transcript）——注意：如果主标题分多行或包含英文词、数字、% 符号（如 "Opus\\n不再通吃"），必须把所有行和其中的英文词、数字全部合并抄全，不要漏掉英文行！
严格按图上实际的字形抄写，不要根据语义去猜、补全或纠正：字被画错了就抄成它看起来的样子，认不出的字写 □。

然后逐个检查主标题里的字符，列出字形不规范的（bad_chars）：
- 糊字、像被涂抹、笔画粘连成团或断裂残缺
- 写错成别的字 / 不存在的字 / 拼贴出的非汉字符号
- 数字或 % 等符号变形、和相邻字粘在一起

字体、粗细、颜色、大小、字间距、换行、对齐都不算问题。忽略副标题和画面里的其它文字。
只返回 JSON：{"transcript": "主标题", "bad_chars": [{"c": "有问题的字", "note": "简述问题"}]}（全部正常则 bad_chars 为 []）`;

  try {
    const r = await callVisionJson(backend, sys, userText, dataUri, 500);
    if (r.error) return { ok: true, skipped: true, error: r.error };
    const verdict = evaluateTitleReport(r.parsed, expectedTitle);
    if (!verdict) return { ok: true, skipped: true, error: 'QA 返回无法解析' };
    return { ...verdict, provider: backend.provider, model: backend.model };
  } catch (e) {
    return { ok: true, skipped: true, error: `QA 调用失败: ${e.message}` };
  }
}

// 画面/角色肢体视觉质检：盲数每个角色的腿/手臂 + 排查严重渲染硬伤
// 返回 { ok, issues?, characters?, provider?, model?, skipped?, error? }
export async function verifyVisual(imagePath, opts = {}) {
  const backend = resolveQaBackend('visual', opts);
  if (!backend) return { ok: true, skipped: true, error: '无 ARK_API_KEY / OPENAI_API_KEY' };

  let dataUri;
  try {
    dataUri = readImageDataUri(imagePath);
  } catch (e) {
    return { ok: true, skipped: true, error: `读图失败: ${e.message}` };
  }

  const sys = '你是严谨的封面插画视觉质检员，只查 AI 生图的明显渲染硬伤（多肢体、肢体断裂错位、角色畸变、意外复制角色、严重崩坏杂字），不评价审美风格。';
  const userText = `仔细检查这张封面插画中的所有主要卡通角色/人物，按从左到右逐一清点肢体并排查严重渲染事故（若画面中没有任何卡通角色或人物，characters 返回空数组 []）：

1. 对每个主要角色，切忌套用「默认 2 条腿 / 2 只手」的先验，必须逐根从左到右如实列出你实际看到的每一条肢体：
   - legs_left_to_right：数组，每条从身体向下伸出的独立腿（含鞋/脚）占一项，写明水平位置（如 x≈55%）和朝向；如果身下画了 3 条腿或 3 只鞋，必须全部列出 3 项！注意：辣椒角色底部自然短弯尖本身不是腿（除非它被拉长变形或连出额外鞋子）。
   - arms_left_to_right：数组，每条从上半身伸出的独立手臂（含手）占一项，写明位置和动作；被物体遮挡只看到 1 条就只列 1 项（不报错）。
   - defects：仅记录该角色的明显解剖/结构硬伤（如：多出第 3 条腿/第 3 只鞋/第 3 只手、手臂/腿悬空脱节、四肢长在错误部位、多头/多眼、角色被意外复制出两个、身体严重断裂畸形）。正常卡通风格化（细线空心四肢、四指手、遮挡只露单腿/单手）绝不算问题！

2. scene_defects：仅记录画面其他严重渲染事故（如：明显乱码/胡乱拼凑的错乱杂字、意外水印、物体严重崩坏穿模）。画风、配色、无标题、构图偏好不算问题。

只返回严格 JSON：
{"characters":[{"name":"角色简述","legs_left_to_right":["..."],"arms_left_to_right":["..."],"defects":[]}],"scene_defects":[]}`;

  try {
    const r = await callVisionJson(backend, sys, userText, dataUri, 700);
    if (r.error) return { ok: true, skipped: true, error: r.error };
    const verdict = evaluateVisualReport(r.parsed);
    if (!verdict) return { ok: true, skipped: true, error: '视觉 QA 返回无法解析' };
    return { ...verdict, provider: backend.provider, model: backend.model };
  } catch (e) {
    return { ok: true, skipped: true, error: `视觉 QA 调用失败: ${e.message}` };
  }
}

/**
 * 统一封面质检入口：按需并行运行标题盲读 + 画面肢体/结构质检。
 * 任一项未通过（ok=false 且非 skipped）即返回整体 ok=false，触发自动重出。
 */
export async function verifyCover(imagePath, opts = {}) {
  const checkTitle = opts.checkTitle !== false && Boolean(opts.expectedTitle);
  const checkVisual = opts.checkVisual !== false;
  if (!checkTitle && !checkVisual) return { ok: true, skipped: true, error: '无启用质检项' };

  const shared = {
    provider: opts.provider,
    arkKey: opts.arkKey,
    arkEndpoint: opts.arkEndpoint,
    apiKey: opts.apiKey,
  };
  const [titleRes, visualRes] = await Promise.all([
    checkTitle ? verifyTitle(imagePath, opts.expectedTitle, { ...shared, model: opts.titleModel }) : Promise.resolve(null),
    checkVisual ? verifyVisual(imagePath, { ...shared, model: opts.visualModel }) : Promise.resolve(null),
  ]);

  const active = [titleRes, visualRes].filter(Boolean);
  const allSkipped = active.every((r) => r.skipped);
  if (allSkipped) {
    return {
      ok: true,
      skipped: true,
      error: active.map((r) => r.error).filter(Boolean).join('；') || '已跳过',
      ...(titleRes ? { title: titleRes } : {}),
      ...(visualRes ? { visual: visualRes } : {}),
    };
  }

  const issues = [];
  if (titleRes && !titleRes.skipped && !titleRes.ok) {
    issues.push(`标题：${titleRes.issues || '渲染异常'}`);
  }
  if (visualRes && !visualRes.skipped && !visualRes.ok) {
    issues.push(`画面：${visualRes.issues || '结构/肢体异常'}`);
  }
  const used = active.find((r) => !r.skipped && r.provider);
  return {
    ok: issues.length === 0,
    issues: issues.join(' | '),
    ...(used ? { provider: used.provider, model: used.model } : {}),
    ...(titleRes ? { foundText: titleRes.foundText, title: titleRes } : {}),
    ...(visualRes ? { visual: visualRes } : {}),
  };
}
