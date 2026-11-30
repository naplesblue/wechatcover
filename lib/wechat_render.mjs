/**
 * wechat_render.mjs — markdown → 微信公众号内联样式 HTML
 *
 * 用 markdown-it 解析（表格/图片/嵌套列表/任务列表/删除线/Callout 全支持），juice 把 CSS 内联
 * （公众号编辑器只认内联 style，会剥 <style>）。配色见 wechat-theme.css。
 *
 * 依赖 markdown-it + juice —— 仅 web UI 排版导出用；封面 CLI 不依赖本模块。
 *
 * 用法：import { renderWechatHtml } from './lib/wechat_render.mjs'
 *       const html = renderWechatHtml(markdownString)
 */
import fs from 'node:fs';
import path from 'node:path';
import MarkdownIt from 'markdown-it';
import juice from 'juice';

const cssPath = path.join(import.meta.dirname, 'wechat-theme.css');
const css = fs.readFileSync(cssPath, 'utf-8');

// 居中暖灰细线（抗微信 ProseMirror 清洗，不输出原生 <hr>）
const DIVIDER_HTML =
  '<section style="margin: 1.8em auto; width: 38%; height: 1px; background-color: #d6cec0; background-image: linear-gradient(to right, rgba(214, 206, 192, 0.15), #c8bfb0, rgba(214, 206, 192, 0.15)); border: none;"></section>';

// GitHub / Obsidian Callout 语义色板
const CALLOUT_CONFIG = {
  NOTE:      { icon: 'ⓘ', label: '注记', accent: '#1B4965', bg: '#F0F4F8' },
  TIP:       { icon: '✦', label: '提示', accent: '#2E7D6B', bg: '#EEF6F3' },
  IMPORTANT: { icon: '◆', label: '重要', accent: '#5B4B8A', bg: '#F4F1FA' },
  WARNING:   { icon: '▲', label: '注意', accent: '#B86E1D', bg: '#FDF6E9' },
  CAUTION:   { icon: '⊘', label: '警告', accent: '#C44536', bg: '#FDF1F0' },
};

const md = new MarkdownIt({ html: true, linkify: true, typographer: false, breaks: false });

// --- 代码块保真：转义后把行首缩进/连续空格/Tab 转为 &nbsp;，换行转 <br> ---
// 单空格保留为普通空格，配合 pre-wrap + break-word，既防微信粘贴塌陷缩进，又让长代码/中文提示词自然折行不溢出
function formatCodeHtml(raw) {
  const trimmed = raw.replace(/\r\n/g, '\n').replace(/\n$/, '');
  return md.utils.escapeHtml(trimmed)
    .replace(/^[ \t]+/gm, m => m.replace(/\t/g, '  ').replace(/ /g, '&nbsp;'))
    .replace(/\t/g, '&nbsp;&nbsp;')
    .replace(/ {2,}/g, m => '&nbsp;'.repeat(m.length))
    .replace(/\n/g, '<br>');
}

md.renderer.rules.fence = (tokens, idx) => {
  const token = tokens[idx];
  const info = token.info ? md.utils.unescapeAll(token.info).trim() : '';
  const langName = info ? info.split(/\s+/g)[0] : '';
  const langAttr = langName ? ` class="language-${md.utils.escapeHtml(langName)}"` : '';
  return `<pre><code${langAttr}>${formatCodeHtml(token.content)}</code></pre>\n`;
};

md.renderer.rules.code_block = (tokens, idx) => {
  const token = tokens[idx];
  return `<pre><code>${formatCodeHtml(token.content)}</code></pre>\n`;
};

// --- 分割线：单层居中暖灰细线 ---
md.renderer.rules.hr = () => `${DIVIDER_HTML}\n`;

// --- 表格外层横向滚动容器 ---
md.renderer.rules.table_open = (tokens, idx, options, env, self) =>
  `<section style="overflow-x: auto; max-width: 100%; margin: 1em 0;">${self.renderToken(tokens, idx, options)}`;

md.renderer.rules.table_close = (tokens, idx, options, env, self) =>
  `${self.renderToken(tokens, idx, options)}</section>\n`;

// --- 外链识别与脚注收集（严格依赖每次调用独立的 env） ---
function isExternalLink(href) {
  if (!href || !/^https?:\/\//i.test(href)) return false;
  try {
    const host = new URL(href).hostname.toLowerCase();
    if (host === 'mp.weixin.qq.com' || host.endsWith('.mp.weixin.qq.com')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function normalizeUrlForCompare(s) {
  return s.trim().replace(/\/+$/, '');
}

function safeDecodeURI(s) {
  try {
    return decodeURI(s);
  } catch {
    return s;
  }
}

function extractLinkPlainText(tokens, openIdx) {
  let depth = 0;
  let text = '';
  for (let i = openIdx; i < tokens.length; i++) {
    depth += tokens[i].nesting;
    if (i > openIdx && depth > 0) {
      const t = tokens[i];
      if (t.type === 'text' || t.type === 'code_inline') {
        text += t.content;
      } else if (t.type === 'softbreak' || t.type === 'hardbreak') {
        text += ' ';
      } else if (t.type === 'image') {
        text += md.renderer.renderInlineAsText(t.children || [], md.options, {});
      }
    }
    if (depth === 0) break;
  }
  return text.trim();
}

md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  const href = token.attrGet('href') || '';
  if (!env || !Array.isArray(env.linkStack) || !isExternalLink(href)) {
    if (env && Array.isArray(env.linkStack)) {
      env.linkStack.push({ mode: 'native' });
    }
    return self.renderToken(tokens, idx, options);
  }

  const plainText = extractLinkPlainText(tokens, idx);
  const normText = normalizeUrlForCompare(plainText);
  const normHref = normalizeUrlForCompare(href);
  const normDecodedHref = normalizeUrlForCompare(safeDecodeURI(href));
  const isBareUrl =
    token.markup === 'linkify' ||
    token.markup === 'autolink' ||
    normText === normHref ||
    normText === normDecodedHref;

  if (isBareUrl) {
    env.linkStack.push({ mode: 'bare' });
    return '<span style="color: #1B4965; word-break: break-all;">';
  }

  let fnIdx = env.footnoteMap.get(href);
  if (!fnIdx) {
    fnIdx = env.footnotes.length + 1;
    const title = plainText || token.attrGet('title') || href;
    env.footnoteMap.set(href, fnIdx);
    env.footnotes.push({ idx: fnIdx, title, href });
  }
  env.linkStack.push({ mode: 'footnote', idx: fnIdx });
  return '<span style="color: #1B4965; border-bottom: 1px solid #1B4965;">';
};

md.renderer.rules.link_close = (tokens, idx, options, env, self) => {
  const entry = env && Array.isArray(env.linkStack) ? env.linkStack.pop() : null;
  if (!entry || entry.mode === 'native') {
    return self.renderToken(tokens, idx, options);
  }
  if (entry.mode === 'bare') {
    return '</span>';
  }
  return `</span><sup style="color: #E07A5F; font-size: 0.75em; line-height: 0; margin-left: 1px;">[${entry.idx}]</sup>`;
};

// 行首字面 bullet（• 等）规范化为标准 markdown 列表标记 —— markdown-it 不认字面
// bullet，会把整块列表并成一个 <p>。缩进宽度按出现顺序归一化为嵌套深度 ×2 空格，
// 避免源文的深缩进（4+ 空格）被 CommonMark 判成 code block。fenced code 内不处理。
const LITERAL_BULLET_RE = /^([ \t]*)[•‣◦▪▫●○・][ \t]*(\S[\s\S]*)?$/;
function normalizeLiteralBullets(text) {
  const out = [];
  let inFence = false;
  let run = []; // 连续 bullet 行块：{ indent, content }
  const flush = () => {
    if (!run.length) return;
    const widths = [...new Set(run.map(r => r.indent))].sort((a, b) => a - b);
    if (out.length && out[out.length - 1].trim() !== '') out.push('');
    for (const r of run) out.push('  '.repeat(widths.indexOf(r.indent)) + '- ' + r.content);
    out.push('');
    run = [];
  };
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) { flush(); inFence = !inFence; out.push(line); continue; }
    const m = inFence ? null : line.match(LITERAL_BULLET_RE);
    if (m) {
      run.push({ indent: m[1].replace(/\t/g, '    ').length, content: (m[2] || '').trim() });
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out.join('\n');
}

// --- Token 流辅助：配对开闭标签 ---
function findMatchingClose(tokens, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    depth += tokens[i].nesting;
    if (depth === 0) return i;
  }
  return tokens.length - 1;
}

function cloneToken(token, overrides) {
  return Object.assign(Object.create(Object.getPrototypeOf(token)), token, overrides);
}

// --- 任务列表前缀解析：[ ] / [x] / [X] ---
function extractTaskPrefix(inlineToken) {
  if (!inlineToken || !inlineToken.children || inlineToken.children.length === 0) {
    return { taskState: null, children: inlineToken?.children || [] };
  }
  const first = inlineToken.children[0];
  if (first.type !== 'text') {
    return { taskState: null, children: inlineToken.children };
  }
  const m = first.content.match(/^\[([ xX])\](?:[ \t]+|$)/);
  if (!m) {
    return { taskState: null, children: inlineToken.children };
  }
  const endsWithSpace = /[ \t]$/.test(m[0]);
  if (!endsWithSpace) {
    const next = inlineToken.children[1];
    if (next && next.type !== 'softbreak' && next.type !== 'hardbreak') {
      return { taskState: null, children: inlineToken.children };
    }
  }
  const taskState = m[1] === ' ' ? 'unchecked' : 'checked';
  const restText = first.content.slice(m[0].length);
  const newChildren = inlineToken.children.slice();
  if (restText.length > 0) {
    newChildren[0] = cloneToken(first, { content: restText });
  } else {
    newChildren.shift();
  }
  return { taskState, children: newChildren };
}

// --- 单图段落自动转 <figure><img ...><figcaption>...</figcaption></figure> ---
function tryRenderFigure(tokens, pOpenIdx, pCloseIdx, env) {
  if (pCloseIdx !== pOpenIdx + 2) return null;
  const inlineToken = tokens[pOpenIdx + 1];
  if (!inlineToken || inlineToken.type !== 'inline' || !inlineToken.children) return null;
  const meaningful = inlineToken.children.filter(
    t => !(t.type === 'text' && t.content.trim() === '')
  );
  if (meaningful.length !== 1 || meaningful[0].type !== 'image') return null;
  const imgToken = meaningful[0];
  const alt = md.renderer.renderInlineAsText(imgToken.children || [], md.options, env).trim();
  if (!alt) return null;
  const imgHtml = md.renderer.renderInline([imgToken], md.options, env);
  return `<figure>${imgHtml}<figcaption>${md.utils.escapeHtml(alt)}</figcaption></figure>\n`;
}

// --- 列表扁平化渲染（兄弟 <section> + 悬挂缩进 + 宽松列表不换行 + start + 任务列表 + 引用继承） ---
function renderList(tokens, listOpenIdx, listCloseIdx, env, ctx, depth, isBlockEnd = true) {
  const listToken = tokens[listOpenIdx];
  const isOrdered = listToken.type === 'ordered_list_open';
  const startAttr = listToken.attrGet('start');
  const parsedStart = startAttr !== null ? parseInt(startAttr, 10) : 1;
  const startNum = Number.isNaN(parsedStart) ? 1 : parsedStart;

  // 收集直接子 list_item 区间
  const items = [];
  for (let i = listOpenIdx + 1; i < listCloseIdx; i++) {
    if (tokens[i].type === 'list_item_open') {
      const closeIdx = findMatchingClose(tokens, i);
      items.push({ openIdx: i, closeIdx });
      i = closeIdx;
    }
  }

  const inBlockquote = Boolean(ctx.inBlockquote);
  const edge = inBlockquote ? '0.4em' : '1em';
  const color = inBlockquote ? 'inherit' : '#333';
  const left = depth * 16;
  const out = [];

  for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
    const item = items[itemIdx];
    const isFirst = itemIdx === 0;
    const isLast = itemIdx === items.length - 1;
    const isFinalItemInBlock = isBlockEnd && isLast;
    const num = startNum + itemIdx;

    // 拆出该 list_item 内的直接子块
    const children = [];
    for (let i = item.openIdx + 1; i < item.closeIdx; i++) {
      if (tokens[i].nesting === 1) {
        const closeIdx = findMatchingClose(tokens, i);
        children.push({ start: i, end: closeIdx, type: tokens[i].type });
        i = closeIdx;
      } else {
        children.push({ start: i, end: i, type: tokens[i].type });
      }
    }

    const firstIsPara = children.length > 0 && children[0].type === 'paragraph_open';
    let taskState = null;
    let firstParaHtml = '';

    if (firstIsPara) {
      const inlineToken = tokens[children[0].start + 1];
      const extracted = extractTaskPrefix(inlineToken);
      taskState = extracted.taskState;
      firstParaHtml = md.renderer.renderInline(extracted.children, md.options, env);
    }

    // 决定前缀与悬挂缩进宽度
    let prefixHtml;
    let hang;
    if (taskState === 'unchecked') {
      prefixHtml = '<span style="color: #888;">☐</span> ';
      hang = '1.15em';
    } else if (taskState === 'checked') {
      prefixHtml = '<span style="color: #1B4965;">☑</span> ';
      hang = '1.15em';
    } else if (isOrdered) {
      prefixHtml = `<span style="color: #888;">${num}.</span> `;
      hang = num >= 100 ? '2.35em' : num >= 10 ? '1.85em' : '1.35em';
    } else {
      const bullet = depth === 0 ? '•' : '◦';
      prefixHtml = `<span style="color: #888;">${bullet}</span> `;
      hang = '1.15em';
    }

    const startChild = firstIsPara ? 1 : 0;
    const hasTrailingChildren = startChild < children.length;
    const itemGap = depth === 0 ? '0.4em' : '0.35em';

    const marginTop = depth === 0 ? (isFirst ? edge : '0.4em') : '0.35em';
    // 只有当本条目本身就是整个列表块的最后一个节点（无后续子列表/续段）时，才把底距设为块尾 edge；
    // 否则紧贴其子项，把块尾 edge 透传给真正的最后一个叶子节点。
    const primaryMarginBottom =
      !hasTrailingChildren && isFinalItemInBlock ? edge : itemGap;

    const primaryStyle =
      `margin: ${marginTop} 0 ${primaryMarginBottom} ${left}px; ` +
      `padding: 0 0 0 ${hang}; text-indent: -${hang}; ` +
      `line-height: 1.75; letter-spacing: 0.02em; color: ${color}; ` +
      `overflow-wrap: break-word; word-break: normal;`;

    out.push(`<section style="${primaryStyle}">${prefixHtml}${firstParaHtml}</section>`);

    // 渲染同一 list_item 的后续子块（续段 / 嵌套列表 / 其他块级元素），全部扁平输出为兄弟节点
    for (let c = startChild; c < children.length; c++) {
      const child = children[c];
      const isLastChild = c === children.length - 1;
      const childIsBlockEnd = isFinalItemInBlock && isLastChild;
      if (child.type === 'paragraph_open') {
        const figureHtml = tryRenderFigure(tokens, child.start, child.end, env);
        if (figureHtml !== null) {
          out.push(figureHtml.trimEnd());
        } else {
          const inlineToken = tokens[child.start + 1];
          const contHtml = inlineToken
            ? md.renderer.renderInline(inlineToken.children || [], md.options, env)
            : '';
          const contBottom = childIsBlockEnd ? edge : itemGap;
          const contStyle =
            `margin: ${itemGap} 0 ${contBottom} ${left}px; ` +
            `padding: 0 0 0 ${hang}; ` +
            `line-height: 1.75; letter-spacing: 0.02em; color: ${color}; ` +
            `overflow-wrap: break-word; word-break: normal;`;
          out.push(`<section style="${contStyle}">${contHtml}</section>`);
        }
      } else if (child.type === 'bullet_list_open' || child.type === 'ordered_list_open') {
        const nested = renderList(tokens, child.start, child.end, env, ctx, depth + 1, childIsBlockEnd);
        if (nested) out.push(nested.trimEnd());
      } else {
        const blockHtml = renderBlockRange(tokens, child.start, child.end + 1, env, ctx);
        if (blockHtml) out.push(blockHtml.trimEnd());
      }
    }
  }

  return out.length ? `${out.join('\n')}\n` : '';
}

// --- 引用块 & GitHub/Obsidian Callout 渲染 ---
function renderBlockquoteOrCallout(tokens, bqOpenIdx, bqCloseIdx, env, ctx) {
  const innerCtx = { ...ctx, inBlockquote: true };

  // 探测首段是否为 [!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION]
  if (bqOpenIdx + 1 < bqCloseIdx && tokens[bqOpenIdx + 1].type === 'paragraph_open') {
    const firstPClose = findMatchingClose(tokens, bqOpenIdx + 1);
    const inlineToken = tokens[bqOpenIdx + 2];
    if (inlineToken && inlineToken.type === 'inline' && inlineToken.children && inlineToken.children.length > 0) {
      const breakIdx = inlineToken.children.findIndex(
        t => t.type === 'softbreak' || t.type === 'hardbreak'
      );
      const headerChildren = breakIdx === -1 ? inlineToken.children : inlineToken.children.slice(0, breakIdx);
      const restChildren = breakIdx === -1 ? [] : inlineToken.children.slice(breakIdx + 1);
      const firstChild = headerChildren[0];

      if (firstChild && firstChild.type === 'text') {
        const m = firstChild.content.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+([\s\S]*))?$/i);
        if (m && !(m[2] === undefined && headerChildren.length > 1)) {
          const cfg = CALLOUT_CONFIG[m[1].toUpperCase()];
          const titleChildren = headerChildren.slice(1);
          const afterTag = m[2] || '';
          if (afterTag) {
            titleChildren.unshift(cloneToken(firstChild, { content: afterTag }));
          }
          const customTitleHtml = titleChildren.length
            ? md.renderer.renderInline(titleChildren, md.options, env).trim()
            : '';
          const titleHtml = customTitleHtml || cfg.label;

          let bodyHtml = '';
          if (restChildren.length > 0) {
            bodyHtml += `<p>${md.renderer.renderInline(restChildren, md.options, env)}</p>\n`;
          }
          bodyHtml += renderBlockRange(tokens, firstPClose + 1, bqCloseIdx, env, innerCtx);

          const hasBody = bodyHtml.trim().length > 0;
          const cardStyle =
            `margin: 1em 0; padding: 12px 14px; border-left: 4px solid ${cfg.accent}; ` +
            `border-radius: 0 6px 6px 0; background: ${cfg.bg}; color: #4a4a4a; ` +
            `font-size: 0.95em; line-height: 1.75;`;
          const titleStyle =
            `margin: 0 0 ${hasBody ? '0.45em' : '0'}; font-weight: bold; color: ${cfg.accent}; ` +
            `font-size: 1em; line-height: 1.5; letter-spacing: 0.02em;`;
          return (
            `<section class="wx-callout" style="${cardStyle}">\n` +
            `<p style="${titleStyle}">${cfg.icon} ${titleHtml}</p>\n` +
            `${bodyHtml}</section>\n`
          );
        }
      }
    }
  }

  const inner = renderBlockRange(tokens, bqOpenIdx + 1, bqCloseIdx, env, innerCtx);
  return `<blockquote>\n${inner}</blockquote>\n`;
}

// --- 块级 Token 递归调度 ---
function renderBlockRange(tokens, startIdx, endIdx, env, ctx) {
  let out = '';
  for (let i = startIdx; i < endIdx; i++) {
    const token = tokens[i];
    if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      const closeIdx = findMatchingClose(tokens, i);
      out += renderList(tokens, i, closeIdx, env, ctx, 0);
      i = closeIdx;
    } else if (token.type === 'blockquote_open') {
      const closeIdx = findMatchingClose(tokens, i);
      out += renderBlockquoteOrCallout(tokens, i, closeIdx, env, ctx);
      i = closeIdx;
    } else if (token.type === 'paragraph_open') {
      const closeIdx = findMatchingClose(tokens, i);
      const figureHtml = tryRenderFigure(tokens, i, closeIdx, env);
      if (figureHtml !== null) {
        out += figureHtml;
      } else {
        out += md.renderer.render(tokens.slice(i, closeIdx + 1), md.options, env);
      }
      i = closeIdx;
    } else if (token.nesting === 1) {
      const closeIdx = findMatchingClose(tokens, i);
      out += md.renderer.render(tokens.slice(i, closeIdx + 1), md.options, env);
      i = closeIdx;
    } else {
      out += md.renderer.render([token], md.options, env);
    }
  }
  return out;
}

export function renderWechatHtml(markdown) {
  const env = {
    footnotes: [],
    footnoteMap: new Map(),
    linkStack: [],
  };

  // 忠实渲染（含首个 # 标题）——所见即所得；标题要不要留在正文由用户自己决定
  const normalized = normalizeLiteralBullets(String(markdown || '').trim());
  const tokens = md.parse(normalized, env);
  let body = renderBlockRange(tokens, 0, tokens.length, env, { inBlockquote: false });

  // 文末外链脚注区
  if (env.footnotes.length > 0) {
    const itemsHtml = env.footnotes
      .map(
        f =>
          `<p class="footnotes">[${f.idx}] ${md.utils.escapeHtml(f.title)}：${md.utils.escapeHtml(f.href)}</p>`
      )
      .join('\n');
    body +=
      `\n${DIVIDER_HTML}\n` +
      `<p style="font-size: 0.9em; font-weight: bold; color: #1B4965; margin: 0.8em 0 0.4em;">参考链接</p>\n` +
      `${itemsHtml}\n`;
  }

  // 根容器用 .wx-root 隔离全局字体与水平 padding，避免污染内层 <section>
  const wrapped = `<section class="wx-root">${body}</section>`;
  const inlined = juice(`<style>${css}</style>${wrapped}`, {
    removeStyleTags: true,
    preserveMediaQueries: false,
    preserveFontFaces: false,
    insertPreservedExtraCss: false,
    applyHeightAttributes: false,
    applyWidthAttributes: false,
  });

  // 清理最外层 .wx-root 及内部辅助 .wx-callout class，保持输出 HTML 干净
  return inlined
    .replace(/^<section\b([^>]*)>/, (m, attrs) => `<section${attrs.replace(/\s+class="wx-root"/, '')}>`)
    .replace(/<section\b([^>]*?)\s+class="wx-callout"([^>]*)>/g, '<section$1$2>');
}
