import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PORT = Number(process.env.ORCA_AGY_PORT || 18790);
const ORCA_ROOT = path.join(os.homedir(), 'AppData', 'Roaming', 'Orca');
const AGY_SESSIONS_ROOT = process.env.ORCA_AGY_SESSIONS_ROOT || path.join(ORCA_ROOT, 'agy-sessions');
const CODEX_SESSIONS_ROOTS = [
  path.join(ORCA_ROOT, 'codex-runtime-home', 'home', 'sessions'),
  path.join(os.homedir(), '.codex', 'sessions')
];
const USAGE_READINGS_PATH = path.join(ORCA_ROOT, 'orca-usage-readings.json');

/**
 * 读取 Orca 本地记录的 Antigravity 与 Codex 额度读数
 */
export function readQuotas() {
  const quotas = [];
  if (!fs.existsSync(USAGE_READINGS_PATH)) return quotas;
  try {
    const raw = JSON.parse(fs.readFileSync(USAGE_READINGS_PATH, 'utf8'));
    const series = raw.series || {};
    for (const [key, val] of Object.entries(series)) {
      const parts = key.split('|');
      const providerRaw = (parts[1] || '').toLowerCase();
      const bucket = parts[3] || 'default';
      if (providerRaw === 'antigravity' && bucket !== 'gemini-5h' && bucket !== 'gemini-weekly') continue;
      if (providerRaw === 'codex' && bucket !== 'session' && bucket !== 'weekly') continue;
      if (providerRaw !== 'antigravity' && providerRaw !== 'codex') continue;
      const pts = val.points || [];
      if (!pts.length) continue;
      const last = pts[pts.length - 1];
      const usedPct = Number(last[1] ?? 0);
      const resetTs = last[2] ? Number(last[2]) * 1000 : null;
      quotas.push({
        provider: providerRaw === 'antigravity' ? 'Antigravity' : 'Codex',
        bucket: parts[3] || 'default',
        windowMinutes: val.windowMinutes || 0,
        usedPct,
        remainingPct: Math.max(0, 100 - usedPct),
        updatedAt: last[0] ? Number(last[0]) * 1000 : null,
        resetAt: resetTs
      });
    }
  } catch {
    // 忽略解析异常
  }
  return quotas;
}

/**
 * 递归查找目录下的 .jsonl 文件
 */
function walkJsonl(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsonl(full, out);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

/**
 * 通用 JSONL 会话解析器（兼容 Antigravity / Codex / CodeBuddy）
 */
function parseJsonlSession(logPath, provider, includeSteps = false) {
  const content = fs.readFileSync(logPath, 'utf8');
  const lines = content ? content.split('\n').filter(Boolean) : [];
  let totalChars = 0;
  let inputChars = 0;
  let outputChars = 0;
  let lastStatus = 'DONE';
  let lastType = 'GENERIC';
  let title = '';
  let model = provider === 'Codex' ? 'GPT / Codex' : (provider === 'CodeBuddy' ? 'CodeBuddy' : '默认/未记录');
  const daily = {};
  const steps = [];

  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      const rawContent = obj.content ?? obj.payload ?? obj.message ?? obj.text ?? '';
      const text = typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent);
      const len = text.length;
      totalChars += len;

      const src = obj.source || obj.role || obj.type || '';
      const isModel = /MODEL|assistant/i.test(src);
      if (isModel) outputChars += len;
      else inputChars += len;

      if (!title && /USER|user/i.test(src) && text.trim()) {
        title = text.replace(/\s+/g, ' ').trim().slice(0, 42);
      }

      const modelMatch = (obj.model && String(obj.model)) ||
        (text.match(/Gemini\s+(?:Hydrogen|Neon|Carbon|Helium)(?:\s*\([^)]+\))?|Claude\s+[A-Za-z0-9.-]+|GPT-[A-Za-z0-9.-]+|gpt-[A-Za-z0-9.-]+/i)?.[0]);
      if (modelMatch) model = modelMatch;

      if (obj.status) lastStatus = obj.status;
      if (obj.type) lastType = obj.type;

      const ts = obj.created_at || obj.timestamp || obj.createdAt;
      if (ts) {
        const day = String(ts).slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
          if (!daily[day]) daily[day] = { steps: 0, tokens: 0, costUsd: 0 };
          const stepTokens = Math.ceil(len / 3.5);
          const rate = isModel ? 5.0 : 1.25;
          daily[day].steps += 1;
          daily[day].tokens += stepTokens;
          daily[day].costUsd += (stepTokens * rate) / 1_000_000;
        }
      }

      if (includeSteps) {
        steps.push({
          stepIndex: obj.step_index ?? steps.length + 1,
          source: src || '-',
          type: obj.type ?? '-',
          status: obj.status ?? '-',
          createdAt: ts ?? null,
          contentChars: len
        });
      }
    } catch {
      // 忽略单行解析异常
    }
  }

  const inputTokens = Math.ceil(inputChars / 3.5);
  const outputTokens = Math.ceil(outputChars / 3.5);
  const estimatedCostUsd = (inputTokens * 1.25 + outputTokens * 5.0) / 1_000_000;

  return {
    title,
    model,
    lineCount: lines.length,
    totalChars,
    estimatedTokens: inputTokens + outputTokens,
    estimatedCostUsd,
    lastStatus,
    lastType,
    daily,
    steps
  };
}

/**
 * 扫描 Antigravity / Codex / CodeBuddy 全部会话
 */
export function scanSessions(providerFilter = 'all') {
  const rawEntries = [];

  // 1. Antigravity
  if (fs.existsSync(AGY_SESSIONS_ROOT)) {
    for (const profile of fs.readdirSync(AGY_SESSIONS_ROOT, { withFileTypes: true }).filter(d => d.isDirectory())) {
      const brainDir = path.join(AGY_SESSIONS_ROOT, profile.name, 'brain');
      if (!fs.existsSync(brainDir)) continue;
      for (const conv of fs.readdirSync(brainDir, { withFileTypes: true }).filter(d => d.isDirectory())) {
        const logPath = path.join(brainDir, conv.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(logPath)) {
          rawEntries.push({ provider: 'Antigravity', id: conv.name, logPath });
        }
      }
    }
  }

  // 2. Codex（合并 Orca runtime 与本机 .codex/sessions）
  for (const codexRoot of CODEX_SESSIONS_ROOTS) {
    for (const logPath of walkJsonl(codexRoot)) {
      const id = path.basename(logPath, '.jsonl');
      rawEntries.push({ provider: 'Codex', id, logPath });
    }
  }

  const byProvider = {
    Antigravity: { sessions: 0, steps: 0, tokens: 0, costUsd: 0 },
    Codex: { sessions: 0, steps: 0, tokens: 0, costUsd: 0 }
  };

  const allSessions = [];
  for (const item of rawEntries) {
    const stat = fs.statSync(item.logPath);
    const parsed = parseJsonlSession(item.logPath, item.provider, false);
    const p = byProvider[item.provider];
    p.sessions += 1;
    p.steps += parsed.lineCount;
    p.tokens += parsed.estimatedTokens;
    p.costUsd += parsed.estimatedCostUsd;

    allSessions.push({
      provider: item.provider,
      conversationId: item.id,
      title: parsed.title || item.id.slice(0, 16),
      model: parsed.model,
      logPath: item.logPath,
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      lineCount: parsed.lineCount,
      estimatedTokens: parsed.estimatedTokens,
      estimatedCostUsd: parsed.estimatedCostUsd,
      lastStatus: parsed.lastStatus,
      lastType: parsed.lastType,
      daily: parsed.daily
    });
  }

  const filtered = providerFilter === 'all'
    ? allSessions
    : allSessions.filter(s => s.provider === providerFilter);

  filtered.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const heatmap = {};
  const byModel = {};
  for (const s of filtered) {
    for (const [day, val] of Object.entries(s.daily)) {
      if (!heatmap[day]) heatmap[day] = { steps: 0, tokens: 0, costUsd: 0 };
      heatmap[day].steps += val.steps;
      heatmap[day].tokens += val.tokens;
      heatmap[day].costUsd += val.costUsd;
    }
    if (!byModel[s.model]) byModel[s.model] = { sessions: 0, steps: 0, tokens: 0, costUsd: 0 };
    byModel[s.model].sessions += 1;
    byModel[s.model].steps += s.lineCount;
    byModel[s.model].tokens += s.estimatedTokens;
    byModel[s.model].costUsd += s.estimatedCostUsd;
  }

  const sessions = filtered.map(({ daily, ...rest }) => rest);
  return {
    providerFilter,
    totalSessions: sessions.length,
    totalEntries: sessions.reduce((sum, s) => sum + s.lineCount, 0),
    totalEstimatedTokens: sessions.reduce((sum, s) => sum + s.estimatedTokens, 0),
    totalEstimatedCostUsd: sessions.reduce((sum, s) => sum + s.estimatedCostUsd, 0),
    byProvider,
    quotas: readQuotas(),
    byModel,
    heatmap,
    sessions
  };
}

export function getSessionDetail(conversationId) {
  const summary = scanSessions('all');
  const hit = summary.sessions.find(s => s.conversationId === conversationId);
  if (!hit) return null;
  const parsed = parseJsonlSession(hit.logPath, hit.provider, true);
  return {
    conversationId,
    provider: hit.provider,
    ...parsed,
    steps: parsed.steps.slice(-20).reverse()
  };
}

const server = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
  if (url.pathname === '/health') {
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url.pathname === '/api/summary') {
    const provider = url.searchParams.get('provider') || 'all';
    res.end(JSON.stringify(scanSessions(provider)));
    return;
  }
  if (url.pathname === '/api/session') {
    const detail = getSessionDetail(url.searchParams.get('id'));
    if (!detail) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Session not found' }));
      return;
    }
    res.end(JSON.stringify(detail));
    return;
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ error: 'Not Found' }));
});

if (process.argv[1] && import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[gee-agy-powertools] Multi-Agent Sidecar listening on http://127.0.0.1:${PORT}`);
  });
}
