#!/usr/bin/env node
/**
 * ai-history — WorkBuddy 开放平台「技能（Skill）zip」打包器。
 *
 * 背景：
 *   开放平台 open.workbuddy.cn 的上传类目是「技能 / 专家 / 专家团 / 连接器 / Buddy 应用」，
 *   并没有 .workbuddy-plugin/plugin.json 插件包上传入口。技能包按官方规范是
 *   单个顶层目录 `{skill-name}/`（内含 SKILL.md、scripts/、references/ 等）。
 *
 * 自包含保证：
 *   技能从开放平台安装后只有 `{skill-name}/` 这一层目录，因此必须自带核心 `lib/*.js`
 *   （放在 `lib/` 下，`bridge.mjs` 的 `../lib` 候选会命中它），并在技能根放一个
 *   `{"type":"module"}` 的 package.json，使 Node 把 `lib/*.js` 当 ESM 加载。
 *
 * 用法：
 *   node workbuddy/pack-skill.mjs [--out <zip路径或目录>]
 * 默认输出：<仓库>/dist/ai-history-skill-<version>.zip
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL_DIR = path.join(ROOT, 'skills', 'ai-history');
const SKILL_NAME = 'ai-history';

// 只收桥链路真实引用的 7 个核心模块；不含 llm.js（DSH 服务端网关客户端），确保包内零 fetch/网络代码。
const CORE_LIB_FILES = [
  'citation-verify.js',
  'code-importance.js',
  'contracts.js',
  'file-interpret.js',
  'history.js',
  'interpret-delta.js',
  'session-bundle.js',
];

export function readSkillVersion(root = ROOT) {
  const text = fs.readFileSync(path.join(root, 'skills', 'ai-history', 'SKILL.md'), 'utf8');
  const m = text.match(/^version:\s*["']?([^"'\r\n]+)["']?\s*$/m);
  if (!m) throw new Error('SKILL.md frontmatter 缺少 version 字段');
  return m[1].trim();
}

/** 收集技能包文件（路径均相对技能目录），并生成包内 ESM package.json。 */
export function collectSkillFiles(root = ROOT) {
  const skillDir = path.join(root, 'skills', 'ai-history');
  const version = readSkillVersion(root);
  const files = [
    { rel: 'SKILL.md', abs: path.join(skillDir, 'SKILL.md') },
    { rel: 'scripts/bridge.mjs', abs: path.join(skillDir, 'scripts', 'bridge.mjs') },
    { rel: 'references/modes.md', abs: path.join(skillDir, 'references', 'modes.md') },
    ...CORE_LIB_FILES.map((name) => ({ rel: `lib/${name}`, abs: path.join(root, 'lib', name) })),
  ];
  for (const f of files) {
    if (!fs.existsSync(f.abs)) throw new Error(`缺少技能包必需文件：${f.abs}`);
  }
  const pkgJson = `${JSON.stringify({
    name: SKILL_NAME,
    version,
    private: true,
    type: 'module',
    description: 'ai-history skill core bridge (ESM)',
    engines: { node: '>=20' },
  }, null, 2)}\n`;
  return [...files.map((f) => ({ name: `${SKILL_NAME}/${f.rel}`, data: fs.readFileSync(f.abs) })), {
    name: `${SKILL_NAME}/package.json`,
    data: Buffer.from(pkgJson, 'utf8'),
  }];
}

/* ------------------------------------------------- 最小 ZIP 写入器（纯 Node 内置模块） */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime() {
  // 固定时间戳，保证相同内容打包结果可复现：2026-01-01 00:00:00
  const year = 2026 - 1980;
  return { date: ((year & 0x7f) << 9) | (1 << 5) | 1, time: 0 };
}

export function createZipBuffer(fileEntries) {
  const dirs = new Set();
  for (const f of fileEntries) {
    const parts = f.name.split('/');
    for (let i = 1; i < parts.length; i += 1) dirs.add(`${parts.slice(0, i).join('/')}/`);
  }
  const { date, time } = dosDateTime();
  const entries = [
    ...[...dirs].sort().map((name) => ({ name, data: Buffer.alloc(0), isDir: true })),
    ...[...fileEntries].sort((a, b) => a.name.localeCompare(b.name)).map((f) => ({ ...f, isDir: false })),
  ];

  const chunks = [];
  const central = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const method = e.isDir ? 0 : 8;
    const compressed = e.isDir ? e.data : zlib.deflateRawSync(e.data, { level: 9 });
    const crc = crc32(e.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(e.isDir ? ((0o40755 << 16) >>> 0) | 0x10 : (0o100644 << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

function parseOut(argv, version) {
  const idx = argv.indexOf('--out');
  const raw = idx !== -1 && argv[idx + 1]
    ? path.resolve(argv[idx + 1])
    : path.join(ROOT, 'dist', `ai-history-skill-${version}.zip`);
  if (raw.endsWith('.zip')) return raw;
  return path.join(raw, `ai-history-skill-${version}.zip`);
}

function main() {
  const version = readSkillVersion(ROOT);
  const zipPath = parseOut(process.argv.slice(2), version);
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  const files = collectSkillFiles(ROOT);
  const zip = createZipBuffer(files);
  fs.writeFileSync(zipPath, zip);
  // 同时产出一份解压态目录，方便本地人工核对与预检（zip 内仍是干净单顶层目录）
  const stageDir = path.join(os.tmpdir(), `ai-history-skill-stage-${version}`);
  fs.rmSync(stageDir, { recursive: true, force: true });
  for (const f of files) {
    const dest = path.join(stageDir, f.name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.data);
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    name: SKILL_NAME,
    version,
    zipPath,
    sizeBytes: zip.length,
    files: files.map((f) => f.name),
    stageDir: path.join(stageDir, SKILL_NAME),
  }, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (e) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: String(e?.message || e) })}\n`);
    process.exitCode = 1;
  }
}
