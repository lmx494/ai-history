#!/usr/bin/env node
/**
 * ai-history — WorkBuddy 可安装插件打包器。
 *
 * 把「同一份核心 lib/ + WorkBuddy 适配层」打成一个干净、自包含、可上架的
 * WorkBuddy 插件包，放到本地市场目录（默认 $WORKBUDDY_CONFIG_DIR 下的
 * plugins/marketplaces/workbuddy-plugins-local/ai-history）。
 *
 * 不会改动 DSH 侧的 index.js / client.js / cordis.patch.yml / package.json，
 * 也不会把 node_modules、.git、生成物打进包里。
 *
 * 用法：node workbuddy/pack.mjs [--out <marketplace-dir>]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_NAME = 'ai-history';

const REQUIRED_FILES = [
  '.workbuddy-plugin/plugin.json',
  'ai.workbuddy/assets/icon.svg',
  'skills/ai-history/SKILL.md',
  'skills/ai-history/scripts/bridge.mjs',
  'skills/ai-history/references/modes.md',
  'lib/citation-verify.js',
  'lib/code-importance.js',
  'lib/contracts.js',
  'lib/file-interpret.js',
  'lib/history.js',
  'lib/interpret-delta.js',
  'lib/llm.js',
  'lib/session-bundle.js',
  'README.md',
  'README.en.md',
  'LICENSE',
  'workbuddy/package.json',
];

function parseOut(argv) {
  const idx = argv.indexOf('--out');
  if (idx !== -1 && argv[idx + 1]) return argv[idx + 1];
  const configDir = process.env.WORKBUDDY_CONFIG_DIR?.trim() || path.join(os.homedir(), '.workbuddy-ai');
  return path.join(configDir, 'plugins', 'marketplaces', 'workbuddy-plugins-local');
}

function main() {
  const marketplaceDir = path.resolve(parseOut(process.argv.slice(2)));
  const target = path.join(marketplaceDir, PLUGIN_NAME);

  for (const rel of REQUIRED_FILES) {
    if (!fs.existsSync(path.join(ROOT, rel))) {
      throw new Error(`缺少打包必需文件：${rel}`);
    }
  }

  // 先清掉旧的插件目录再精确复制，避免历史遗留文件混入上架包
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.join(target, '.workbuddy-plugin'), { recursive: true });
  fs.mkdirSync(path.join(target, 'ai.workbuddy', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(target, 'skills', 'ai-history', 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(target, 'skills', 'ai-history', 'references'), { recursive: true });
  fs.mkdirSync(path.join(target, 'lib'), { recursive: true });

  for (const rel of REQUIRED_FILES) {
    const destRel = rel === 'workbuddy/package.json' ? 'package.json' : rel;
    fs.copyFileSync(path.join(ROOT, rel), path.join(target, destRel));
  }
  process.stdout.write(`${JSON.stringify({ ok: true, plugin: PLUGIN_NAME, target, files: REQUIRED_FILES.length }, null, 2)}\n`);
}

try {
  main();
} catch (e) {
  process.stderr.write(`${JSON.stringify({ ok: false, error: String(e?.message || e) })}\n`);
  process.exitCode = 1;
}
