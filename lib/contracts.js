/**
 * contracts.js — 契约加载入口。
 *
 * 优先按包名加载 `@lmx-ecosystem/contracts`（安装/链接后的正常形态）；
 * 本地开发未安装时回退到相对路径 `../contracts/src/index.js`（相对仓库根 history/）。
 * 契约包是唯一的字段/校验事实源，本插件不另造同义字段。
 */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

let mod;
try {
  mod = await import('@lmx-ecosystem/contracts');
} catch (pkgErr) {
  const fallbackPath = path.resolve(HERE, '..', '..', 'contracts', 'src', 'index.js');
  try {
    mod = await import(pathToFileURL(fallbackPath).href);
  } catch (fallbackErr) {
    throw new Error(
      `ERR_CONTRACTS_LOAD: 无法加载 @lmx-ecosystem/contracts（包名错误: ${String(pkgErr?.message || pkgErr)}；` +
        `相对回退 ${fallbackPath} 错误: ${String(fallbackErr?.message || fallbackErr)}）`,
    );
  }
}

export const {
  validateHistoryOutput,
  validateKnowledgeCardDraft,
  toMemoryDomainCandidatePayload,
  createGuardedMemorySink,
  createSlotRegistry,
  validateSlotManifest,
  toLosslessJson,
  isPlainObject,
  hasPlaceholder,
} = mod;
