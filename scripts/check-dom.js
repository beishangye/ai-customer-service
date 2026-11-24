'use strict';

/**
 * 静态检查：HTML 里的 id 与 JS 里引用的 id 必须一一对应
 * 用法：node scripts/check-dom.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const TARGETS = [
  { html: 'index.html', scripts: ['assets/chat.js', 'assets/telemetry.js'] },
  { html: 'admin.html', scripts: ['assets/admin.js', 'assets/telemetry.js'] },
];

let failures = 0;

function readFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function idsInHtml(html) {
  const ids = new Set();
  const re = /\sid="([^"]+)"/g;
  let m;
  while ((m = re.exec(html)) !== null) ids.add(m[1]);
  return ids;
}

function idsInJs(js) {
  const refs = new Set();
  const patterns = [/\$\('([^']+)'\)/g, /getElementById\('([^']+)'\)/g];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(js)) !== null) refs.add(m[1]);
  }
  return refs;
}

for (const target of TARGETS) {
  const html = readFile(target.html);
  const ids = idsInHtml(html);

  for (const script of target.scripts) {
    const js = readFile(script);
    for (const ref of idsInJs(js)) {
      if (!ids.has(ref)) {
        console.error('  MISSING  ' + target.html + ' 缺少 #' + ref + '（引用于 ' + script + '）');
        failures += 1;
      }
    }
  }

  const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
  for (const src of scripts) {
    if (/^https?:\/\//.test(src)) continue;
    if (!fs.existsSync(path.join(ROOT, src))) {
      console.error('  MISSING  资源不存在：' + src + '（引用于 ' + target.html + '）');
      failures += 1;
    }
  }

  const links = [...html.matchAll(/<link[^>]+href="([^"]+)"/g)].map((m) => m[1]);
  for (const href of links) {
    if (/^https?:\/\//.test(href)) continue;
    if (!fs.existsSync(path.join(ROOT, href))) {
      console.error('  MISSING  资源不存在：' + href + '（引用于 ' + target.html + '）');
      failures += 1;
    }
  }

  console.log('checked ' + target.html + ' (' + ids.size + ' ids, ' + scripts.length + ' scripts)');
}

if (failures > 0) {
  console.error('\ncheck-dom: ' + failures + ' 处引用不一致');
  process.exit(1);
}

console.log('\ncheck-dom: 全部引用一致');
