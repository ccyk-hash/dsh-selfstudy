#!/usr/bin/env node
/**
 * verify-bundle.mjs — dsh-selfstudy 提交前静态门禁
 *
 * 校验 6 项（见 dsh_selfstudy_v16.md §1.3）：
 *   ① dsh.client.platform === 'web'
 *   ② exports['./client'] 指向存在的文件
 *   ③ lib/client.js 以 window.__ModuleLoader__.load({ id: "dsh-selfstudy" 开头
 *   ④ 无白名单外 @deepseek-ai/* 的 require(...)
 *   ⑤ lib/index.js 导出 apply
 *   ⑥ cordis.patch.yml 含 id: dsh-selfstudy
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

/* ---------- ⑤ index.js 导出 apply ---------- */
if (!isFile('lib/index.js')) {
  bad('⑤ lib/index.js 导出 apply', '文件缺失');
} else {
  const idx = read('lib/index.js');
  if (/export\s+(?:async\s+)?function\s+apply\s*\(/.test(idx) || /export\s*\{[^}]*\bapply\b[^}]*\}/.test(idx)) {
    ok('⑤ lib/index.js 导出 apply', '');
  } else {
    bad('⑤ lib/index.js 导出 apply', '未找到 apply 导出');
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
