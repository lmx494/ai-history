/**
 * file-interpret.js — /h <路径>：读取目标文件或目录，生成一份中文 Markdown interpret 文档。
 *
 * 约束：
 *   - 只读用户指定的路径，不修改源文件；interpret 文档写入：
 *     - 文件目标：同目录 `<target>.interpret.md`
 *     - 目录目标：目标目录内部 `<target>/<目录名>.interpret.md`
 *   - 调用模型只有 deps.chat 一个出口；未注入时由上层 fail-closed。
 *   - 内容超限时显式截断并在提示词里告知模型，禁止脑补未读取的内容。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { normalizeChatText } from './history.js';
import { stripOuterQuotes } from './session-bundle.js';

const MAX_SINGLE_CHARS = 120_000;
const MAX_DIR_FILES = 40;
const MAX_DIR_CHARS = 120_000;
const MAX_PER_FILE_CHARS = 8_000;
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 400;
const MAX_DEPTH = 6;

const IGNORED_DIRS = new Set([
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
]);

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf',
  '.zip', '.7z', '.rar', '.gz', '.tar', '.bz2', '.xz',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.class', '.pyc', '.pyo', '.o', '.obj', '.lib',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.mov', '.avi', '.webm', '.wav', '.flac',
  '.sqlite', '.db', '.wasm',
]);

/**
 * 计算 interpret 文档输出路径：
 *   - 文件目标：同目录 `<file>.interpret.md`
 *   - 目录目标：目标目录内部 `<dir>/<dirName>.interpret.md`
 * @param {string} target
 * @param {'file' | 'directory'} kind
 */
export function interpretOutputPath(target, kind) {
  if (kind === 'directory') {
    const base = path.basename(target) || 'interpret';
    return path.join(target, `${base}.interpret.md`);
  }
  return `${target}.interpret.md`;
}

function isGeneratedArtifact(name) {
  return (
    name.endsWith('.interpret.md') ||
    name.endsWith('.interpret.md.error.txt') ||
    name.endsWith('.解读.md') ||
    name.endsWith('.解读.md.error.txt')
  );
}

/**
 * 解析并校验 /h 的路径输入：去引号、展开 ~、相对路径按 cwd 解析为绝对路径。
 * @param {string} input
 * @param {string | undefined} cwd
 * @returns {{ target: string, kind: 'file' | 'directory', stat: import('node:fs').Stats }}
 */
export function resolveInputPath(input, cwd) {
  let raw = stripOuterQuotes(typeof input === 'string' ? input : '');
  if (!raw) {
    throw new Error('ERR_HISTORY_EMPTY_PATH: 缺少文件或目录路径（用法：/h <文件或目录路径>）');
  }
  if (raw === '~') {
    raw = os.homedir();
  } else if (/^~[\\/]/u.test(raw)) {
    raw = path.join(os.homedir(), raw.slice(2));
  }
  const base = typeof cwd === 'string' && cwd.trim().length > 0 ? path.resolve(cwd.trim()) : process.cwd();
  const target = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    throw new Error(`ERR_HISTORY_PATH_NOT_FOUND: 路径不存在：${target}`);
  }
  if (!stat.isFile() && !stat.isDirectory()) {
    throw new Error(`ERR_HISTORY_PATH_UNSUPPORTED: 仅支持文件或目录：${target}`);
  }
  return { target, kind: stat.isDirectory() ? 'directory' : 'file', stat };
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function readTextFile(file) {
  const stat = fs.statSync(file);
  const length = Math.min(stat.size, MAX_READ_BYTES);
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(file, 'r');
  let bytes = 0;
  try {
    bytes = fs.readSync(fd, buf, 0, length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const slice = buf.subarray(0, bytes);
  if (looksBinary(slice)) return { binary: true, size: stat.size };
  return {
    binary: false,
    size: stat.size,
    text: slice.toString('utf8'),
    truncated: stat.size > bytes,
  };
}

function snapshotFile(target, stat) {
  if (BINARY_EXTS.has(path.extname(target).toLowerCase())) {
    throw new Error(`ERR_HISTORY_BINARY_PATH: 目标是二进制/非文本文件，无法解读：${target}`);
  }
  const read = readTextFile(target);
  if (read.binary) {
    throw new Error(`ERR_HISTORY_BINARY_PATH: 目标看起来是二进制文件，无法解读：${target}`);
  }
  let text = read.text;
  let truncated = read.truncated;
  if (text.length > MAX_SINGLE_CHARS) {
    text = text.slice(0, MAX_SINGLE_CHARS);
    truncated = true;
  }
  if (!text.trim()) {
    throw new Error(`ERR_HISTORY_EMPTY_PATH: 目标文件为空，无法解读：${target}`);
  }
  return {
    kind: 'file',
    target,
    displayName: path.basename(target),
    tree: '',
    files: [{ relative: path.basename(target), content: text, truncated, size: stat.size }],
    totalChars: text.length,
    truncated,
  };
}

function snapshotDirectory(target, outputPath) {
  const files = [];
  const treeLines = [];
  let skipped = 0;
  let treeTruncated = false;
  let totalChars = 0;
  const excluded = new Set(
    [outputPath, outputPath ? `${outputPath}.error.txt` : null]
      .filter(Boolean)
      .map((p) => path.resolve(p).toLowerCase()),
  );

  const walk = (dir, rel, depth) => {
    if (files.length >= MAX_DIR_FILES || treeLines.length >= MAX_TREE_ENTRIES) {
      treeTruncated = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      skipped++;
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (files.length >= MAX_DIR_FILES) {
        treeTruncated = true;
        return;
      }
      if (treeLines.length >= MAX_TREE_ENTRIES) {
        treeTruncated = true;
        return;
      }
      const abs = path.join(dir, ent.name);
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (excluded.has(path.resolve(abs).toLowerCase())) {
        skipped++;
        continue;
      }
      if (ent.isFile() && isGeneratedArtifact(ent.name)) {
        skipped++;
        continue;
      }
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) {
          skipped++;
          continue;
        }
        treeLines.push(`${'  '.repeat(depth)}${ent.name}/`);
        if (depth < MAX_DEPTH) walk(abs, relPath, depth + 1);
      } else if (ent.isFile()) {
        if (BINARY_EXTS.has(path.extname(ent.name).toLowerCase())) {
          skipped++;
          continue;
        }
        if (files.length >= MAX_DIR_FILES) {
          treeTruncated = true;
          continue;
        }
        let stat;
        try {
          stat = fs.statSync(abs);
        } catch {
          skipped++;
          continue;
        }
        if (stat.size === 0 || stat.size > MAX_READ_BYTES) {
          skipped++;
          continue;
        }
        const read = readTextFile(abs);
        if (read.binary) {
          skipped++;
          continue;
        }
        const remaining = MAX_DIR_CHARS - totalChars;
        if (remaining <= 0) {
          treeTruncated = true;
          skipped++;
          continue;
        }
        let text = read.text;
        let truncated = read.truncated;
        if (text.length > MAX_PER_FILE_CHARS) {
          text = text.slice(0, MAX_PER_FILE_CHARS);
          truncated = true;
        }
        if (text.length > remaining) {
          text = text.slice(0, remaining);
          truncated = true;
        }
        totalChars += text.length;
        files.push({ relative: relPath, content: text, truncated, size: stat.size });
        treeLines.push(`${'  '.repeat(depth)}${ent.name}`);
      }
    }
  };

  walk(target, '', 0);
  if (files.length === 0) {
    throw new Error(`ERR_HISTORY_NO_TEXT_FILES: 目录内没有可读取的文本文件：${target}`);
  }
  return {
    kind: 'directory',
    target,
    displayName: path.basename(target) || target,
    tree: `${treeLines.join('\n')}${treeTruncated ? '\n…（目录树或文件列表已截断）' : ''}`,
    files,
    totalChars,
    truncated: treeTruncated || files.some((f) => f.truncated),
    skippedCount: skipped,
  };
}

function numberLines(text) {
  const lines = text.split(/\r?\n/u);
  const width = String(lines.length).length;
  return lines.map((line, i) => `${String(i + 1).padStart(width)} | ${line}`).join('\n');
}

/**
 * @param {ReturnType<typeof snapshotFile> | ReturnType<typeof snapshotDirectory>} snapshot
 * @returns {string}
 */
export function buildFileInterpretPrompt(snapshot) {
  const lines = [];
  lines.push('你是代码与文档解读助手。请阅读下方给出的目标快照，生成一份中文 Markdown interpret 文档。');
  lines.push('');
  lines.push('## 铁律（必须遵守）');
  lines.push('1. 只依据下方给出的目录树与文件内容做解读，禁止编造未出现的文件、函数、配置、依赖或行为；无法确定时明确写“从已读取内容无法确定”。');
  lines.push('2. 直接输出 Markdown 文档本身，不要 JSON、不要额外解释、不要用代码围栏包裹整篇文档。');
  lines.push(`3. 文档标题使用 "# ${snapshot.displayName} interpret"，按内容选择章节：概览、结构与职责、关键流程与核心逻辑、关键配置与依赖、使用方式、注意事项与风险、阅读建议。`);
  lines.push('4. 引用文件或代码时标注相对路径与行号（如 src/index.js:12-20）；行号以每行左侧标注为准，不得虚构路径或行号。');
  lines.push('5. 这是供人阅读的解读草稿，不是审查报告；不要写“已审查通过”等结论，也不要修改任何源文件。');
  lines.push('');
  lines.push('## 目标信息');
  lines.push(`- 路径: ${snapshot.target}`);
  lines.push(`- 类型: ${snapshot.kind === 'directory' ? '目录' : '文件'}`);
  lines.push(`- 名称: ${snapshot.displayName}`);
  lines.push(`- 已读取文本文件数: ${snapshot.files.length}`);
  lines.push(`- 已读取字符数: ${snapshot.totalChars}`);
  if (snapshot.truncated) {
    lines.push('- 注意: 内容或目录列表已按上限截断，不得假设截断部分的内容。');
  }
  if (snapshot.kind === 'directory') {
    lines.push('');
    lines.push('## 目录树（仅列出参与解读的文本文件与目录）');
    lines.push(snapshot.tree || '（空）');
  }
  lines.push('');
  lines.push('## 文件内容（左侧数字为行号）');
  for (const f of snapshot.files) {
    lines.push(`<<<FILE ${f.relative} size=${f.size}${f.truncated ? ' truncated=yes' : ''}>>>`);
    lines.push(numberLines(f.content));
    lines.push('<<<END FILE>>>');
    lines.push('');
  }
  lines.push('请直接输出 Markdown interpret 文档。');
  return lines.join('\n');
}

function stripWrappingFence(text) {
  let s = text.replace(/^\uFEFF/u, '').trim();
  const fence = s.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/iu);
  if (fence) s = fence[1].trim();
  return s;
}

/**
 * 同步读取目标并准备解读提示词，不调用模型。
 * 命令处理器先用它做路径校验和快照，随后可把模型调用放到后台，避免阻塞 UI 输入框。
 * @param {string} inputPath /h 后的原始输入
 * @param {string | undefined} cwd
 * @returns {{ snapshot: object, prompt: string, outputPath: string }}
 */
export function prepareFileInterpretation(inputPath, cwd) {
  const resolved = resolveInputPath(inputPath, cwd);
  const outputPath = interpretOutputPath(resolved.target, resolved.kind);
  const snapshot =
    resolved.kind === 'directory'
      ? snapshotDirectory(resolved.target, outputPath)
      : snapshotFile(resolved.target, resolved.stat);
  return {
    snapshot,
    prompt: buildFileInterpretPrompt(snapshot),
    outputPath,
  };
}

/**
 * 校验模型返回内容并写入输出文件（文件目标 `${file}.interpret.md`；目录目标 `<dir>/<目录名>.interpret.md`）。
 * @param {ReturnType<typeof prepareFileInterpretation>} prepared
 * @param {unknown} rawResult
 */
export function finalizeFileInterpretation(prepared, rawResult) {
  const rawText = normalizeChatText(rawResult);
  if (!rawText.trim()) {
    throw new Error('ERR_HISTORY_EMPTY_COMPLETION: 模型返回空内容');
  }
  const doc = stripWrappingFence(rawText);
  if (doc.length < 20) {
    throw new Error('ERR_HISTORY_EMPTY_INTERPRETATION: 模型返回的解读内容过短，未写入文件');
  }
  fs.writeFileSync(prepared.outputPath, doc.endsWith('\n') ? doc : `${doc}\n`, 'utf8');
  return {
    target: prepared.snapshot.target,
    kind: prepared.snapshot.kind,
    outputPath: prepared.outputPath,
    chars: doc.length,
    files: prepared.snapshot.files.length,
  };
}

/**
 * 在 interpret 文档旁写一个错误说明（不改动已有的有效 interpret 文档）。
 * @param {ReturnType<typeof prepareFileInterpretation>} prepared
 * @param {unknown} error
 */
export function writeFileInterpretationError(prepared, error) {
  const errorPath = `${prepared.outputPath}.error.txt`;
  const message = String(error?.message || error);
  fs.writeFileSync(
    errorPath,
    `ai-history /h 生成失败：${message}\n目标：${prepared.snapshot.target}\n时间：${new Date().toISOString()}\n`,
    'utf8',
  );
  return errorPath;
}

/**
 * 生成目标路径的 interpret 文档并落盘。
 * @param {string} inputPath /h 后的原始输入
 * @param {{ chat: (prompt: string, opts?: Record<string, unknown>) => Promise<unknown> | unknown, signal?: AbortSignal, cwd?: string }} deps
 */
export async function generateFileInterpretation(inputPath, deps = {}) {
  if (!deps || typeof deps.chat !== 'function') {
    throw new Error('ERR_HISTORY_NO_CHAT: 缺少 deps.chat（模型调用必须依赖注入）');
  }
  const prepared = prepareFileInterpretation(inputPath, deps.cwd);
  const rawResult = await deps.chat(prepared.prompt, {
    kind: 'file-interpretation',
    ...(deps.signal ? { signal: deps.signal } : {}),
  });
  return finalizeFileInterpretation(prepared, rawResult);
}
