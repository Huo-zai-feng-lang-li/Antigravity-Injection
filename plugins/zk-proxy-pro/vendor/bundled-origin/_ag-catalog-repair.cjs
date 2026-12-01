"use strict";

/**
 * _ag-catalog-repair.cjs · v9.9.536-hotfix1
 * 旧版 LS 目录修复：占位符外壳 + 默认模型 + 推荐组
 *
 * 背景 A (2026-11-26 实测)：
 *   旧 LS 主对话固定以 `gemini-2.5-pro`(MODEL_GOOGLE_GEMINI_2_5_PRO) 作占位符发请求，
 *   再由 _ag-gemini37-compat.cjs 改写成用户实际选择的 uid。
 *   官方 fetchAvailableModels 当天只剩 14 个模型，2.5 Pro 被下架 → LS 的模型注册表里没有它，
 *   SendUserCascadeMessage 在本地直接报 `unknown model key MODEL_GOOGLE_GEMINI_2_5_PRO: model not found`，
 *   请求根本没发出，表现为「模型不回复」。
 *
 * 背景 B (2026-12-01 实测)：
 *   官方目录收窄到 11 个模型后，不再下发 `defaultAgentModelId`（旧快照里是 gemini-3.8-flash-high），
 *   `agentModelSorts` 的 Recommended 组也只剩两个 `claude-*-disabled` 占位项；
 *   旧客户端靠 defaultAgentModelId 初始化 selectedModel，拿不到就是空选择，
 *   输入框显示「No Model Selected」、发消息弹「Select Model to Send Message」。
 *   同时 `gemini-4-hydrogen-sonar` / `gemini-3.8-flash-tiered` 缺少 displayName，下拉出现空白行。
 *
 * 治法 (往而不害)：
 *   只在 LS 消费的 fetchAvailableModels 响应里做最小补齐——
 *   外壳模型、缺失的 displayName、失效的默认模型、空掉的推荐组；
 *   不删改官方已有条目，任何解析失败都返回 null，调用方原样透传。
 */

const zlib = require("zlib");

/** 旧 LS 占位符的模型 uid（compat 侧的 SOURCE_MODEL） */
const SHELL_UID = "gemini-2.5-pro";
/** 旧 LS 占位符的模型键（LS 报错里的 unknown model key） */
const SHELL_MODEL_KEY = "MODEL_GOOGLE_GEMINI_2_5_PRO";
const SHELL_DISPLAY_NAME = "Gemini 2.5 Pro";
/** 兜底配额时间：远期，避免前端把外壳显示成额度耗尽 */
const FALLBACK_RESET_TIME = "2099-12-31T00:00:00Z";

/** 官方不再下发默认模型时用的兜底 uid（当前唯一全档可用的 Gemini 4 档） */
const DEFAULT_MODEL_UID = "gemini-4-hydrogen-sonar";
/** 服务端省略 displayName 的已知模型 → 展示名 */
const DISPLAY_NAME_BY_UID = {
  "gemini-4-hydrogen-sonar": "Gemini 4 Hydrogen",
  "gemini-3.8-flash-tiered": "Gemini 3.8 Flash (Tiered)",
};
/** 不进推荐组的 uid：11-30 下线名单（前端补丁已按 label 屏蔽）与图像模型 */
const SORTS_DENYLIST = new Set([
  "gemini-3.8-flash-tiered",
  "gemini-3.1-flash-image",
]);

/**
 * 判断某 uid 在目录里是否可选。
 * @param {Record<string, any>} models 目录的 models 字典
 * @param {string} uid 模型 uid
 * @returns {boolean} 存在且未被 disabled 标记时返回 true
 */
function isUsableModel(models, uid) {
  const entry = models[uid];
  return !!entry && typeof entry === "object" && entry.disabled !== true;
}

/**
 * 以目录里真实存在的模型项为模板克隆外壳项，保证字段形状跟随服务端。
 * @param {Record<string, any>|null|undefined} models 目录的 models 字典
 * @returns {Record<string, any>} 外壳模型项（已深拷贝，不与模板共享引用）
 */
function buildShellEntry(models) {
  const template =
    (models && (models["gemini-2.5-flash"] || Object.values(models)[0])) ||
    null;
  const entry = template
    ? JSON.parse(JSON.stringify(template))
    : {
        displayName: SHELL_DISPLAY_NAME,
        supportsImages: true,
        supportsThinking: true,
        maxTokens: 1048576,
        maxOutputTokens: 65535,
        apiProvider: "API_PROVIDER_GOOGLE_GEMINI",
        modelProvider: "MODEL_PROVIDER_GOOGLE",
        supportedMimeTypes: {},
      };
  entry.displayName = SHELL_DISPLAY_NAME;
  entry.model = SHELL_MODEL_KEY;
  entry.recommended = false;
  entry.disabled = false;
  if (!entry.quotaInfo || typeof entry.quotaInfo !== "object") {
    entry.quotaInfo = { remainingFraction: 1, resetTime: FALLBACK_RESET_TIME };
  } else {
    entry.quotaInfo.remainingFraction = 1;
    if (!entry.quotaInfo.resetTime) {
      entry.quotaInfo.resetTime = FALLBACK_RESET_TIME;
    }
  }
  return entry;
}

/**
 * 目录缺失外壳模型时补回一条（幂等）。
 * @param {Record<string, any>} parsed fetchAvailableModels 响应对象
 * @returns {number} 实际新增条数（0 或 1）
 */
function ensureLegacyShellModels(parsed) {
  const models = parsed && parsed.models;
  if (!models || typeof models !== "object" || Array.isArray(models)) return 0;
  if (models[SHELL_UID]) return 0;
  models[SHELL_UID] = buildShellEntry(models);
  return 1;
}

/**
 * 补齐缺失的 displayName。
 * @param {Record<string, any>} models models 字典
 * @returns {number} 补名条数
 */
function ensureDisplayNames(models) {
  let changed = 0;
  for (const uid of Object.keys(DISPLAY_NAME_BY_UID)) {
    const entry = models[uid];
    if (!entry || typeof entry !== "object") continue;
    const name = entry.displayName;
    if (typeof name === "string" && name.trim()) continue;
    entry.displayName = DISPLAY_NAME_BY_UID[uid];
    changed += 1;
  }
  return changed;
}

/**
 * 计算可进推荐组的 uid：可选、非下线名单、非 tab 补全伪模型、且服务端没标 recommended:false。
 * 默认模型排在最前，避免用户打开下拉先看到次要档位。
 * @param {Record<string, any>} models models 字典
 * @returns {string[]} 可推荐的 uid 列表
 */
function pickRecommendedUids(models) {
  const uids = Object.keys(models).filter((uid) => {
    if (uid.startsWith("tab_")) return false;
    if (SORTS_DENYLIST.has(uid)) return false;
    if (!isUsableModel(models, uid)) return false;
    const entry = models[uid];
    return entry.recommended !== false;
  });
  const at = uids.indexOf(DEFAULT_MODEL_UID);
  if (at > 0) {
    uids.splice(at, 1);
    uids.unshift(DEFAULT_MODEL_UID);
  }
  return uids;
}

/**
 * 默认模型缺失或指向不可用项时补一条（幂等）。
 * @param {Record<string, any>} parsed fetchAvailableModels 响应对象
 * @param {Record<string, any>} models models 字典
 * @returns {number} 变更条数（0 或 1）
 */
function ensureDefaultModel(parsed, models) {
  const current = parsed.defaultAgentModelId;
  if (typeof current === "string" && current && isUsableModel(models, current)) {
    return 0;
  }
  const fallback = isUsableModel(models, DEFAULT_MODEL_UID)
    ? DEFAULT_MODEL_UID
    : pickRecommendedUids(models)[0];
  if (!fallback) return 0;
  parsed.defaultAgentModelId = fallback;
  return 1;
}

/**
 * 保证 Recommended 组存在，并把可推荐 uid 并进组（幂等）。
 * 组里原本没有可用项时，可用项排到前面，避免下拉开头全是禁用占位。
 * @param {Record<string, any>} parsed fetchAvailableModels 响应对象
 * @param {Record<string, any>} models models 字典
 * @returns {number} 变更条数
 */
function ensureRecommendedGroup(parsed, models) {
  const wanted = pickRecommendedUids(models);
  let changed = 0;

  if (!Array.isArray(parsed.agentModelSorts) || parsed.agentModelSorts.length === 0) {
    parsed.agentModelSorts = [{ displayName: "Recommended", groups: [] }];
    changed += 1;
  }
  const sort = parsed.agentModelSorts[0];
  if (!sort || typeof sort !== "object") return changed;
  if (!Array.isArray(sort.groups) || sort.groups.length === 0) {
    sort.groups = [];
    changed += 1;
  }
  if (!sort.groups[0] || typeof sort.groups[0] !== "object") {
    sort.groups[0] = { modelIds: [] };
    changed += 1;
  }
  const group = sort.groups[0];
  if (!Array.isArray(group.modelIds)) {
    group.modelIds = [];
    changed += 1;
  }
  if (!wanted.length) return changed;

  const existing = group.modelIds;
  const additions = wanted.filter((uid) => !existing.includes(uid));
  if (!additions.length) return changed;

  const hasUsable = existing.some((uid) => isUsableModel(models, uid));
  group.modelIds = hasUsable ? existing.concat(additions) : additions.concat(existing);
  return changed + additions.length;
}

/**
 * 目录级修复：补名 → 补默认模型 → 补推荐组（全部幂等）。
 * @param {Record<string, any>} parsed fetchAvailableModels 响应对象
 * @returns {number} 变更条数，0 表示无需改写
 */
function ensureCatalogUsable(parsed) {
  const models = parsed && parsed.models;
  if (!models || typeof models !== "object" || Array.isArray(models)) return 0;
  let changed = 0;
  changed += ensureDisplayNames(models);
  changed += ensureDefaultModel(parsed, models);
  changed += ensureRecommendedGroup(parsed, models);
  return changed;
}

/**
 * 修复 fetchAvailableModels 响应体：gzip/明文均可，解压 → 补齐 → 按原编码回写。
 * 任何异常或无需修复都返回 null，调用方原样透传。
 * @param {Buffer} bodyBuf 官方响应体
 * @param {string} contentEncoding 原 content-encoding 头（仅用于识别，实际以魔数为准）
 * @returns {{buf: Buffer, gzip: boolean, added: number}|null}
 */
function repairAvailableModelsBody(bodyBuf, contentEncoding) {
  if (!Buffer.isBuffer(bodyBuf) || bodyBuf.length === 0) return null;
  const isGzip = bodyBuf.length > 2 && bodyBuf[0] === 0x1f && bodyBuf[1] === 0x8b;
  try {
    const raw = isGzip ? zlib.gunzipSync(bodyBuf) : bodyBuf;
    const parsed = JSON.parse(raw.toString("utf8"));
    const added =
      ensureLegacyShellModels(parsed) + ensureCatalogUsable(parsed);
    if (!added) return null;
    const out = Buffer.from(JSON.stringify(parsed), "utf8");
    return { buf: isGzip ? zlib.gzipSync(out) : out, gzip: isGzip, added };
  } catch (e) {
    return null;
  }
}

module.exports = {
  SHELL_UID,
  SHELL_MODEL_KEY,
  DEFAULT_MODEL_UID,
  DISPLAY_NAME_BY_UID,
  buildShellEntry,
  ensureLegacyShellModels,
  ensureDisplayNames,
  pickRecommendedUids,
  ensureDefaultModel,
  ensureRecommendedGroup,
  ensureCatalogUsable,
  repairAvailableModelsBody,
};
