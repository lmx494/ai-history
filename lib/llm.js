/**
 * llm.js — 默认模型出口：OpenAI 兼容 chat/completions 单轮调用。
 *
 * 定位：history 的"零网络"铁律指插件核心不含网络代码；网络只允许从这一个模块出去
 * （与 dsh-ai-review/lib/llm.js 同一模式）。默认对准 DSH 内置 openai-gateway
 * （127.0.0.1:8326，可用 DSH_OPENAI_GATEWAY_PORT 覆盖），baseUrl/apiKey/model 全部可配，
 * 任何 OpenAI 兼容端点都能用。测试与 workflow-engine 嵌入场景仍可通过 config.chat 整体注入替换。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class LlmFail extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

export function readGatewayPort() {
  const p = parseInt(process.env.DSH_OPENAI_GATEWAY_PORT || '', 10);
  return p >= 1 && p <= 65535 ? p : 8326;
}

export const GATEWAY_DEFAULTS = {
  baseUrl: `http://127.0.0.1:${readGatewayPort()}/v1`,
  apiKeyFile: path.join(os.homedir(), '.dsh', 'openai-gateway', 'api-key'),
  apiKey: '',
  historyModel: 'deepseek-account/deepseek-flash',
  historyTimeoutMs: 180_000,
};

async function readApiKey(cfg) {
  const env = String(process.env.DSH_OPENAI_GATEWAY_API_KEY ?? '').trim();
  if (env) return env;
  if (cfg.apiKey) return String(cfg.apiKey);
  try {
    return fs.readFileSync(cfg.apiKeyFile, 'utf8').trim();
  } catch {
    return '';
  }
}

/**
 * 创建默认 chat 函数，签名与 deps.chat 一致：
 *   chat(prompt, { signal }) → Promise<string>
 * @param {object} cfg mergeConfig 后的配置
 */
export function createGatewayChat(cfg) {
  const c = { ...GATEWAY_DEFAULTS, ...cfg };
  return async function gatewayChat(prompt, opts = {}) {
    const apiKey = await readApiKey(c);
    const ctrl = new AbortController();
    const timer = setTimeout(
      () => ctrl.abort(new LlmFail('timeout', `timeout after ${c.historyTimeoutMs}ms`)),
      c.historyTimeoutMs,
    );
    const relay = () => ctrl.abort(new LlmFail('aborted', 'caller aborted'));
    const outer = opts?.signal;
    if (outer) {
      if (outer.aborted) relay();
      else outer.addEventListener('abort', relay, { once: true });
    }
    const url = `${String(c.baseUrl).replace(/\/+$/, '')}/chat/completions`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: c.historyModel,
          messages: [{ role: 'user', content: prompt }],
          stream: false,
          temperature: 0.2,
        }),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        /* malformed */
      }
      if (!res.ok) {
        const msg = (json?.error?.message || text).slice(0, 200);
        const reason = res.status === 429 ? 'rate' : res.status === 401 || res.status === 403 ? 'auth' : 'http';
        throw new LlmFail(reason, `HTTP ${res.status}: ${msg}`);
      }
      const content = json?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        throw new LlmFail('empty', 'model returned empty content');
      }
      return content;
    } catch (e) {
      if (e instanceof LlmFail) throw e;
      if (e?.name === 'AbortError') {
        throw new LlmFail(ctrl.signal.reason?.reason || 'timeout', String(ctrl.signal.reason?.message || e.message));
      }
      throw new LlmFail('network', String(e?.message || e).slice(0, 200));
    } finally {
      clearTimeout(timer);
      if (outer) outer.removeEventListener('abort', relay);
    }
  };
}
