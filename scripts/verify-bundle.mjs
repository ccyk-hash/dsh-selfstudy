#!/usr/bin/env node
/**
 * verify-bundle.mjs — dsh-selfstudy 提交前静态门禁
 *
 * 校验 9 项（见 dsh_selfstudy_v16.md §1.3 与 dsh_selfstudy_v0_3_upgrade_plan.md Phase 4）：
 *   ① dsh.client.platform === 'web'
 *   ② exports['./client'] 指向存在的文件
 *   ③ lib/client.js 以 window.__ModuleLoader__.load({ id: "dsh-selfstudy" 开头
 *   ④ 无白名单外 @deepseek-ai/* 的 require(...)
 *   ⑤ lib/index.js 导出 apply
 *   ⑥ cordis.patch.yml 含 id: dsh-selfstudy
 *   ⑦ engines.node 含 24.22.3，且 DSH 兼容范围允许 0.3.0-rc.1、无 <0.3.0 硬上限
 *   ⑧ dsh.client.inject 含 @deepseek-ai/dsh-client-ui-slots
 *   ⑨ lib/agent.js 无 schema: { type: "json" } 回退
 *
 * 用法：node scripts/verify-bundle.mjs [--quiet]
 * 退出码：0 全绿 / 1 有失败项
 */

import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const QUIET = process.argv.includes('--quiet');

/** require() 白名单：只允许平台下发的浏览器端模块 */
const REQUIRE_WHITELIST = [
  'react',
  'react-dom',
  'react/jsx-runtime',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-runtime',
  '@deepseek-ai/dsh-client-ui-theme',
  '@deepseek-ai/dsh-client-locale',
];

/* ---------- 版本范围工具（仅用于 Node / DSH 兼容区间核验，不引入额外依赖） ---------- */
function parseVersion(text) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text ?? '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

function compareVersion(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (a.pre[i] === undefined) return -1;
    if (b.pre[i] === undefined) return 1;
    const aNum = /^\d+$/.test(a.pre[i]);
    const bNum = /^\d+$/.test(b.pre[i]);
    if (aNum && bNum) {
      const diff = Number(a.pre[i]) - Number(b.pre[i]);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (a.pre[i] !== b.pre[i]) {
      return a.pre[i] < b.pre[i] ? -1 : 1;
    }
  }
  return 0;
}

function bumpVersion(v, index) {
  const parts = [v.major, v.minor, v.patch];
  parts[index] += 1;
  for (let i = index + 1; i < parts.length; i += 1) parts[i] = 0;
  return { major: parts[0], minor: parts[1], patch: parts[2], pre: ['0'] };
}

function expandComparator(token) {
  const m = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token);
  const base = m ? parseVersion(m[2]) : null;
  if (!m || !base) return null;
  const op = m[1] ?? '=';
  if (op === '^') {
    const index = base.major > 0 ? 0 : base.minor > 0 ? 1 : 2;
    return [
      { op: '>=', version: base },
      { op: '<', version: bumpVersion(base, index) },
    ];
  }
  if (op === '~') {
    return [
      { op: '>=', version: base },
      { op: '<', version: bumpVersion(base, 1) },
    ];
  }
  return [{ op, version: base }];
}

function allowsVersion(range, versionText) {
  const target = parseVersion(versionText);
  if (!target || typeof range !== 'string') return false;
  const alternatives = range.split('||');
  return alternatives.some((alt) => {
    const normalized = alt.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
    const tokens = normalized.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return false;
    const comparators = [];
    for (const token of tokens) {
      const expanded = expandComparator(token);
      if (!expanded) return false;
      comparators.push(...expanded);
    }
    const allMatch = comparators.every(({ op, version }) => {
      const cmp = compareVersion(target, version);
      if (op === '>=') return cmp >= 0;
      if (op === '<=') return cmp <= 0;
      if (op === '>') return cmp > 0;
      if (op === '<') return cmp < 0;
      return cmp === 0;
    });
    if (!allMatch) return false;
    if (target.pre.length === 0) return true;
    return comparators.some(({ version }) =>
      version.pre.length > 0
      && version.major === target.major
      && version.minor === target.minor
      && version.patch === target.patch);
  });
}

const hasBlockingDshUpperBound = (range) => /(?:^|[^<])<\s*0\.3\.0(?:-0)?(?=$|\s|\|)/.test(range);

const results = [];
const ok = (name, detail = '') => results.push({ pass: true, name, detail });
const bad = (name, detail = '') => results.push({ pass: false, name, detail });

const abs = (p) => join(ROOT, p);
const read = (p) => readFileSync(abs(p), 'utf8');
const isFile = (p) => existsSync(abs(p)) && statSync(abs(p)).isFile();

/* ---------- 读取清单 ---------- */
let pkg;
try {
  pkg = JSON.parse(read('package.json'));
} catch (err) {
  bad('package.json 可解析', err.message);
  finish();
}

/* ---------- ① platform ---------- */
const platform = pkg?.dsh?.client?.platform;
if (platform === 'web') ok('① dsh.client.platform === "web"', platform);
else bad('① dsh.client.platform === "web"', `实际为 ${JSON.stringify(platform)}`);

/* ---------- ② exports['./client'] ---------- */
const clientExport = pkg?.exports?.['./client'];
if (typeof clientExport !== 'string') {
  bad('② exports["./client"] 存在', `实际为 ${JSON.stringify(clientExport)}`);
} else if (!isFile(clientExport)) {
  bad('② exports["./client"] 指向存在的文件', `${clientExport} 不存在`);
} else {
  ok('② exports["./client"] 指向存在的文件', clientExport);
}

/* ---------- ③ client.js 闭包形状 ---------- */
let clientSrc = '';
if (!isFile('lib/client.js')) {
  bad('③ lib/client.js 存在', '文件缺失');
} else {
  clientSrc = read('lib/client.js');
  // 允许前导空白/注释，随后必须是 __ModuleLoader__.load({ ... id: "dsh-selfstudy"
  const head = clientSrc.replace(/^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*/, '');
  const shape = /^window\.__ModuleLoader__\.load\(\s*\{[\s\S]*?\bid\s*:\s*['"`]dsh-selfstudy['"`]/;
  if (shape.test(head)) ok('③ lib/client.js 以 __ModuleLoader__.load 闭包开头', 'id = dsh-selfstudy');
  else bad('③ lib/client.js 以 __ModuleLoader__.load 闭包开头', `开头为: ${head.slice(0, 80)}`);

  /* ---------- ④ require 白名单 ---------- */
  const offenders = [];
  for (const m of clientSrc.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const spec = m[1];
    const allowed = REQUIRE_WHITELIST.some((w) => spec === w || spec.startsWith(w + '/'));
    if (!allowed) offenders.push(spec);
  }
  if (offenders.length === 0) ok('④ 无非白名单 require()', `白名单 ${REQUIRE_WHITELIST.length} 项`);
  else bad('④ 无非白名单 require()', [...new Set(offenders)].join(', '));
}

/* ---------- ⑤ index.js 导出 apply 且同时声明 tools/commands ---------- */
if (!isFile('lib/index.js')) {
  bad('⑤ lib/index.js 导出 apply 且同时 inject tools/commands', '文件缺失');
} else {
  const idx = read('lib/index.js');
  const hasApply = /export\s+(?:async\s+)?function\s+apply\s*\(/.test(idx) || /export\s*\{[^}]*\bapply\b[^}]*\}/.test(idx);
  const hasAgentInject = /ctx\.inject\(\s*\[\s*['"]tools['"]\s*,\s*['"]commands['"]\s*\]/.test(idx);
  if (hasApply && hasAgentInject) {
    ok('⑤ lib/index.js 导出 apply 且同时 inject tools/commands', '');
  } else if (!hasApply) {
    bad('⑤ lib/index.js 导出 apply 且同时 inject tools/commands', '未找到 apply 导出');
  } else {
    bad('⑤ lib/index.js 导出 apply 且同时 inject tools/commands', '未找到 ctx.inject([\'tools\', \'commands\'], ...)');
  }
}

/* ---------- ⑥ cordis.patch.yml ---------- */
if (!isFile('cordis.patch.yml')) {
  bad('⑥ cordis.patch.yml 含 id: dsh-selfstudy', '文件缺失');
} else {
  const patch = read('cordis.patch.yml');
  if (/^\s*-?\s*id:\s*['"]?dsh-selfstudy['"]?\s*$/m.test(patch)) ok('⑥ cordis.patch.yml 含 id: dsh-selfstudy', '');
  else bad('⑥ cordis.patch.yml 含 id: dsh-selfstudy', '未匹配到插入行');
}

/* ---------- ⑦ engines.node 与 DSH 兼容范围 ---------- */
const NODE_MIN = '24.22.3';
const DSH_TARGET = '0.3.0-rc.1';
const nodeRange = pkg?.engines?.node;
const nodeOk = typeof nodeRange === 'string'
  && /(?:^|[^\d.])24\.22\.3(?![\d.])/.test(nodeRange)
  && allowsVersion(nodeRange, NODE_MIN);
const dshRanges = [
  ['engines.dsh', pkg?.engines?.dsh],
  ['peerDependencies["@deepseek-ai/dsh"]', pkg?.peerDependencies?.['@deepseek-ai/dsh']],
].filter(([, range]) => typeof range === 'string');
const dshAllowsTarget = dshRanges.some(([, range]) => allowsVersion(range, DSH_TARGET));
const blockingDshRanges = dshRanges.filter(([, range]) => hasBlockingDshUpperBound(range));
if (nodeOk && dshRanges.length > 0 && dshAllowsTarget && blockingDshRanges.length === 0) {
  ok('⑦ engines.node 与 DSH 兼容范围允许 0.3.0-rc.1（无 <0.3.0 硬上限）',
    `node=${nodeRange}; ${dshRanges.map(([k, v]) => `${k}=${v}`).join('; ')}`);
} else {
  const reasons = [];
  if (!nodeOk) reasons.push(`engines.node=${JSON.stringify(nodeRange)} 未包含并允许 ${NODE_MIN}`);
  if (dshRanges.length === 0) reasons.push('缺少 engines.dsh 与 peerDependencies["@deepseek-ai/dsh"]');
  else if (!dshAllowsTarget) reasons.push(`DSH 兼容范围不允许 ${DSH_TARGET}`);
  if (blockingDshRanges.length > 0) {
    reasons.push(`存在 <0.3.0 硬上限：${blockingDshRanges.map(([k, v]) => `${k}=${v}`).join('; ')}`);
  }
  bad('⑦ engines.node 与 DSH 兼容范围允许 0.3.0-rc.1（无 <0.3.0 硬上限）', reasons.join('；'));
}

/* ---------- ⑧ dsh.client.inject 完整性 ---------- */
const clientInject = pkg?.dsh?.client?.inject;
if (Array.isArray(clientInject) && clientInject.includes('@deepseek-ai/dsh-client-ui-slots')) {
  ok('⑧ dsh.client.inject 含 @deepseek-ai/dsh-client-ui-slots', clientInject.join(', '));
} else {
  bad('⑧ dsh.client.inject 含 @deepseek-ai/dsh-client-ui-slots', `实际为 ${JSON.stringify(clientInject)}`);
}

/* ---------- ⑨ lib/agent.js 禁止回退到 type: "json" schema ---------- */
if (!isFile('lib/agent.js')) {
  bad('⑨ lib/agent.js 无 schema: { type: "json" } 回退', '文件缺失');
} else {
  const agentSrc = read('lib/agent.js');
  const legacyJsonSchema = /schema\s*:\s*\{\s*type\s*:\s*['"]json['"]\s*\}/;
  if (legacyJsonSchema.test(agentSrc)) {
    bad('⑨ lib/agent.js 无 schema: { type: "json" } 回退', '仍存在旧 schema 声明');
  } else {
    ok('⑨ lib/agent.js 无 schema: { type: "json" } 回退', '');
  }
}

/* ---------- 附加卫生检查（非 §1.3 必需，作为提醒） ---------- */
const warnings = [];
const depNames = Object.keys(pkg?.dependencies ?? {});
const leaked = depNames.filter((n) => n.startsWith('@deepseek-ai/'));
if (leaked.length) warnings.push(`dependencies 中出现 @deepseek-ai/*：${leaked.join(', ')}（应放 peerDependencies）`);
if (pkg?.type !== 'module') warnings.push('package.json 缺少 "type": "module"');
for (const key of ['lib/index.js', 'lib/client.js', 'web/index.html']) {
  if (!existsSync(abs(key))) warnings.push(`尚未创建：${key}`);
}

finish();

function finish() {
  const name = 'dsh-selfstudy · verify-bundle';
  if (!QUIET) {
    console.log(`\n${name}`);
    console.log('─'.repeat(56));
    for (const r of results) {
      console.log(`${r.pass ? '  ✔' : '  ✘'} ${r.name}${r.detail ? `  →  ${r.detail}` : ''}`);
    }
    if (warnings.length) {
      console.log('\n提醒：');
      for (const w of warnings) console.log(`  · ${w}`);
    }
    const failed = results.filter((r) => !r.pass);
    console.log('─'.repeat(56));
    console.log(failed.length === 0 ? `全绿：${results.length}/${results.length} 项通过\n` : `失败：${failed.length}/${results.length} 项\n`);
  }
  process.exit(results.every((r) => r.pass) ? 0 : 1);
}
