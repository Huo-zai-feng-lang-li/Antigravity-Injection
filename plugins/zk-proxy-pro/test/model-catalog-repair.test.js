"use strict";

// v9.9.536-hotfix1 · fetchAvailableModels 目录修复单测
// 背景 A: 旧 LS 主对话固定发占位符 gemini-2.5-pro; 官方 2026-11-26 目录删掉该项后,
//         SendUserCascadeMessage 直接报 "unknown model key MODEL_GOOGLE_GEMINI_2_5_PRO"。
// 背景 B: 2026-12-01 官方目录不再下发 defaultAgentModelId, Recommended 组只剩 claude-*-disabled,
//         旧客户端落到「No Model Selected」; 另有两档缺 displayName。
// 覆盖: 外壳注入 / 补名 / 默认模型兜底 / 推荐组补齐 / 幂等 / gzip 改写 / 坏包不误伤。
const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");

// 只测纯函数模块，避免 require source.js 拉起代理进程/定时器
const repair = require(
  path.join(__dirname, "..", "vendor", "bundled-origin", "_ag-catalog-repair.cjs"),
);

function baseCatalog() {
  return {
    models: {
      "gemini-3-flash": {
        displayName: "Gemini 3 Flash",
        model: "MODEL_PLACEHOLDER_M18",
        recommended: true,
        maxTokens: 1048576,
      },
      "gemini-2.5-flash": {
        displayName: "Gemini 3.5 Flash Lite",
        model: "MODEL_GOOGLE_GEMINI_2_5_FLASH",
        recommended: true,
        maxTokens: 1048576,
      },
    },
    agentModelSorts: [
      { displayName: "Recommended", groups: [{ modelIds: ["gemini-3-flash"] }] },
    ],
    defaultAgentModelId: "gemini-3-flash",
  };
}

/** 已完全修复、再跑一遍不会产生变更的目录 */
function settledCatalog() {
  const obj = baseCatalog();
  obj.agentModelSorts[0].groups[0].modelIds = ["gemini-3-flash", "gemini-2.5-flash"];
  return obj;
}

test("目录缺 2.5 Pro 时补回外壳模型，原有模型不动", () => {
  const obj = baseCatalog();
  const added = repair.ensureLegacyShellModels(obj);
  assert.equal(added, 1);
  assert.ok(obj.models["gemini-2.5-pro"], "应注入 gemini-2.5-pro");
  assert.equal(obj.models["gemini-2.5-pro"].model, "MODEL_GOOGLE_GEMINI_2_5_PRO");
  assert.equal(obj.models["gemini-2.5-pro"].displayName, "Gemini 2.5 Pro");
  assert.equal(obj.models["gemini-2.5-pro"].recommended, false);
  assert.equal(obj.models["gemini-3-flash"].model, "MODEL_PLACEHOLDER_M18");
  assert.equal(Object.keys(obj.models).length, 3);
});

test("已存在 2.5 Pro 时不重复注入（幂等）", () => {
  const obj = baseCatalog();
  obj.models["gemini-2.5-pro"] = {
    displayName: "Gemini 2.5 Pro",
    model: "MODEL_GOOGLE_GEMINI_2_5_PRO",
    recommended: false,
  };
  assert.equal(repair.ensureLegacyShellModels(obj), 0);
  assert.equal(Object.keys(obj.models).length, 3);
});

test("外壳模型不写进 agentModelSorts，避免污染下拉", () => {
  const obj = baseCatalog();
  repair.ensureLegacyShellModels(obj);
  const ids = obj.agentModelSorts[0].groups[0].modelIds;
  assert.deepEqual(ids, ["gemini-3-flash"]);
});

test("缺 displayName 的已知模型补名", () => {
  const obj = baseCatalog();
  obj.models["gemini-4-hydrogen-sonar"] = { recommended: true, model: "MODEL_PLACEHOLDER_M578" };
  obj.models["gemini-3.8-flash-tiered"] = { recommended: true, model: "MODEL_PLACEHOLDER_M322" };
  assert.equal(repair.ensureDisplayNames(obj.models), 2);
  assert.equal(obj.models["gemini-4-hydrogen-sonar"].displayName, "Gemini 4 Hydrogen");
  assert.equal(obj.models["gemini-3.8-flash-tiered"].displayName, "Gemini 3.8 Flash (Tiered)");
  assert.equal(repair.ensureDisplayNames(obj.models), 0);
});

test("默认模型缺失时兜底成 Gemini 4 Hydrogen", () => {
  const obj = baseCatalog();
  obj.models["gemini-4-hydrogen-sonar"] = { displayName: "Gemini 4 Hydrogen", recommended: true };
  obj.defaultAgentModelId = null;
  assert.equal(repair.ensureDefaultModel(obj, obj.models), 1);
  assert.equal(obj.defaultAgentModelId, "gemini-4-hydrogen-sonar");
});

test("默认模型指向 disabled 项时同样兜底", () => {
  const obj = baseCatalog();
  obj.models["gemini-4-hydrogen-sonar"] = { displayName: "Gemini 4 Hydrogen", recommended: true };
  obj.models["claude-opus-5-5-disabled"] = { displayName: "Claude Opus 5.5", disabled: true };
  obj.defaultAgentModelId = "claude-opus-5-5-disabled";
  assert.equal(repair.ensureDefaultModel(obj, obj.models), 1);
  assert.equal(obj.defaultAgentModelId, "gemini-4-hydrogen-sonar");
});

test("默认模型可用时不覆盖", () => {
  const obj = baseCatalog();
  assert.equal(repair.ensureDefaultModel(obj, obj.models), 0);
  assert.equal(obj.defaultAgentModelId, "gemini-3-flash");
});

test("推荐组只剩禁用占位时，可用项排到前面", () => {
  const obj = baseCatalog();
  obj.models["claude-opus-5-5-disabled"] = { displayName: "Claude Opus 5.5", disabled: true };
  obj.agentModelSorts = [
    { displayName: "Recommended", groups: [{ modelIds: ["claude-opus-5-5-disabled"] }] },
  ];
  assert.ok(repair.ensureRecommendedGroup(obj, obj.models) > 0);
  const ids = obj.agentModelSorts[0].groups[0].modelIds;
  assert.deepEqual(ids, ["gemini-3-flash", "gemini-2.5-flash", "claude-opus-5-5-disabled"]);
});

test("推荐组缺失时建组，重复执行幂等", () => {
  const obj = baseCatalog();
  delete obj.agentModelSorts;
  assert.ok(repair.ensureRecommendedGroup(obj, obj.models) > 0);
  assert.ok(Array.isArray(obj.agentModelSorts));
  assert.deepEqual(obj.agentModelSorts[0].groups[0].modelIds, ["gemini-3-flash", "gemini-2.5-flash"]);
  assert.equal(repair.ensureRecommendedGroup(obj, obj.models), 0);
});

test("下线名单与图像模型不进推荐组", () => {
  const obj = baseCatalog();
  obj.models["gemini-3.8-flash-tiered"] = { displayName: "Gemini 3.8 Flash (Tiered)", recommended: true };
  obj.models["gemini-3.1-flash-image"] = { displayName: "Gemini 3.1 Flash Image", recommended: true };
  repair.ensureRecommendedGroup(obj, obj.models);
  const ids = obj.agentModelSorts[0].groups[0].modelIds;
  assert.ok(!ids.includes("gemini-3.8-flash-tiered"));
  assert.ok(!ids.includes("gemini-3.1-flash-image"));
});

test("tab_* 补全伪模型不进推荐组，默认模型排最前", () => {
  const obj = baseCatalog();
  obj.models["gemini-4-hydrogen-sonar"] = { recommended: true };
  obj.models["tab_flash_lite_preview"] = { recommended: true };
  obj.agentModelSorts = [{ displayName: "Recommended", groups: [{ modelIds: [] }] }];
  repair.ensureRecommendedGroup(obj, obj.models);
  const ids = obj.agentModelSorts[0].groups[0].modelIds;
  assert.equal(ids[0], "gemini-4-hydrogen-sonar");
  assert.ok(!ids.some((uid) => uid.startsWith("tab_")));
});

test("gzip 响应体：解压 → 补齐 → 重新压缩，编码标记为 gzip", () => {
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(baseCatalog()), "utf8"));
  const out = repair.repairAvailableModelsBody(gz, "gzip");
  assert.ok(out, "应返回改写结果");
  assert.equal(out.gzip, true);
  assert.ok(out.added >= 1);
  const parsed = JSON.parse(zlib.gunzipSync(out.buf).toString("utf8"));
  assert.equal(parsed.models["gemini-2.5-pro"].model, "MODEL_GOOGLE_GEMINI_2_5_PRO");
  assert.deepEqual(parsed.agentModelSorts[0].groups[0].modelIds, [
    "gemini-3-flash",
    "gemini-2.5-flash",
  ]);
});

test("非 gzip 明文响应体同样可改写", () => {
  const plain = Buffer.from(JSON.stringify(baseCatalog()), "utf8");
  const out = repair.repairAvailableModelsBody(plain, "");
  assert.ok(out);
  assert.equal(out.gzip, false);
  const parsed = JSON.parse(out.buf.toString("utf8"));
  assert.ok(parsed.models["gemini-2.5-pro"]);
});

test("已彻底修复的响应体不重写（返回 null，原样透传）", () => {
  const obj = settledCatalog();
  obj.models["gemini-2.5-pro"] = {
    displayName: "Gemini 2.5 Pro",
    model: "MODEL_GOOGLE_GEMINI_2_5_PRO",
    recommended: false,
  };
  const plain = Buffer.from(JSON.stringify(obj), "utf8");
  assert.equal(repair.repairAvailableModelsBody(plain, ""), null);
});

test("ensureCatalogUsable 连续两次，第二次零变更", () => {
  const obj = baseCatalog();
  obj.models["gemini-4-hydrogen-sonar"] = { recommended: true };
  obj.defaultAgentModelId = null;
  assert.ok(repair.ensureCatalogUsable(obj) > 0);
  assert.equal(repair.ensureCatalogUsable(obj), 0);
});

test("坏 JSON / 非对象响应体返回 null，不误伤", () => {
  assert.equal(repair.repairAvailableModelsBody(Buffer.from("{not json"), ""), null);
  assert.equal(repair.repairAvailableModelsBody(Buffer.from('{"models":[]}'), ""), null);
  assert.equal(repair.repairAvailableModelsBody(Buffer.alloc(0), ""), null);
});
