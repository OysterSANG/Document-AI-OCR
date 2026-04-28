/**
 * Proxy server for SAP Document Information Extraction (DOX) API
 * Handles OAuth token acquisition and API calls to avoid CORS issues
 */

require("dotenv").config();
const express = require("express");
const axios = require("axios");
const multer = require("multer");
const FormData = require("form-data");
const cors = require("cors");
const qs = require("qs");
const { execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.use(cors());
app.use(express.json({ limit: "50mb" }));
app.use(express.static("webapp"));

// ── DOX Credentials (from .env) ──────────────────────────────────────────────
const DOX = {
  apiBaseUrl: process.env.DOX_API_URL,
  restPath:   process.env.DOX_REST_PATH,
  uaaUrl:     process.env.DOX_UAA_URL,
  clientId:   process.env.DOX_CLIENT_ID,
  clientSecret: process.env.DOX_CLIENT_SECRET
};

// ── Token Cache ──────────────────────────────────────────────────────────────
let tokenCache = { token: null, expiresAt: 0 };

async function getAccessToken() {
  if (tokenCache.token && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token;
  }
  const response = await axios.post(
    `${DOX.uaaUrl}/oauth/token`,
    qs.stringify({ grant_type: "client_credentials" }),
    {
      auth: { username: DOX.clientId, password: DOX.clientSecret },
      headers: { "Content-Type": "application/x-www-form-urlencoded" }
    }
  );
  tokenCache.token = response.data.access_token;
  tokenCache.expiresAt = Date.now() + (response.data.expires_in - 60) * 1000;
  return tokenCache.token;
}

// ── GET /api/schemas ─ List available schemas for the UI dropdown ────────────
app.get("/api/schemas", async (req, res) => {
  try {
    const token = await getAccessToken();
    const response = await axios.get(
      `${DOX.apiBaseUrl}${DOX.restPath}/schemas?clientId=default&limit=100&offset=0`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }
    );
    const schemas = (response.data.schemas || []).map(s => ({
      id: s.id,
      name: s.name,
      documentType: s.documentType,
      description: s.schemaDescription,
      predefined: s.predefined
    }));
    res.json(schemas);
  } catch (err) {
    console.error("Schemas error:", err.response?.data || err.message);
    res.status(500).json({ error: "Failed to load schemas" });
  }
});

// ── GET /api/templates ─ List active DOX templates ────────────────────────────
app.get("/api/templates", async (req, res) => {
  try {
    const token = await getAccessToken();
    const response = await axios.get(
      `${DOX.apiBaseUrl}${DOX.restPath}/templates?clientId=default&limit=50`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }
    );
    const result = (response.data.results || [])
      .filter(t => t.name && t.id && t.isActive)
      .map(t => ({
        id: t.id,
        name: t.name,
        schemaId: t.schemaId,
        schemaName: t.schemaName,
        documentType: t.documentType,
        status: t.status
      }));
    res.json(result);
  } catch (err) {
    console.error("Templates error:", err.response?.data || err.message);
    res.status(500).json({ error: "Failed to load templates" });
  }
});

// ── GET /api/dox-confirmed?fileName=xxx ─ Get best CONFIRMED result ───────────
app.get("/api/dox-confirmed", async (req, res) => {
  try {
    const token = await getAccessToken();
    const headers = { Authorization: `Bearer ${token}` };
    const fileName = req.query.fileName;

    // First try: find the template for this file and use its associated doc
    const tplRes = await axios.get(
      `${DOX.apiBaseUrl}${DOX.restPath}/templates?clientId=default&limit=50`,
      { headers, timeout: 15000 }
    );
    const templates = tplRes.data.results || [];
    for (const t of templates) {
      if (t.isActive && t.documentAssociations && t.documentAssociations.length > 0) {
        const docId = t.documentAssociations[0].id;
        try {
          const d = await axios.get(
            `${DOX.apiBaseUrl}${DOX.restPath}/document/jobs/${docId}`,
            { headers, timeout: 30000 }
          );
          if (d.data.fileName === fileName) {
            console.log("DOX confirmed via template:", t.name, "| items:", (d.data.extraction?.lineItems||[]).length);
            return res.json(d.data);
          }
        } catch (e) { /* skip */ }
      }
    }

    // Fallback: search CONFIRMED jobs by fileName, pick latest
    const jobsRes = await axios.get(
      `${DOX.apiBaseUrl}${DOX.restPath}/document/jobs?clientId=default&limit=50&status=CONFIRMED`,
      { headers, timeout: 15000 }
    );
    const jobs = (jobsRes.data.results || []).filter(j => j.fileName === fileName);
    if (jobs.length === 0) {
      return res.status(404).json({ error: "No CONFIRMED document found for: " + fileName });
    }
    jobs.sort((a, b) => new Date(b.created) - new Date(a.created));
    const detail = await axios.get(
      `${DOX.apiBaseUrl}${DOX.restPath}/document/jobs/${jobs[0].id}`,
      { headers, timeout: 30000 }
    );
    console.log("DOX confirmed via search:", fileName, "| items:", (detail.data.extraction?.lineItems||[]).length);
    res.json(detail.data);
  } catch (err) {
    console.error("DOX confirmed error:", err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.message || err.message });
  }
});

// ── POST /api/extract ─ Upload document and start extraction job ─────────────
app.post("/api/extract", upload.single("file"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const token = await getAccessToken();

    // Fix Chinese filename encoding from multer
    const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');

    const schemaId = req.body.schemaId;
    const templateId = req.body.templateId;
    const documentType = req.body.documentType || "invoice";
    const options = { schemaId, clientId: "default", documentType };
    if (templateId) {
      options.templateId = templateId;
    }
    console.log("Extract options:", JSON.stringify(options), "| file:", originalName);

    const form = new FormData();
    form.append("file", req.file.buffer, {
      filename: originalName,
      contentType: req.file.mimetype
    });
    form.append("options", JSON.stringify(options));

    const jobResponse = await axios.post(
      `${DOX.apiBaseUrl}${DOX.restPath}/document/jobs`,
      form,
      {
        headers: { Authorization: `Bearer ${token}`, ...form.getHeaders() },
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
        timeout: 60000
      }
    );

    res.json({ jobId: jobResponse.data.id, status: jobResponse.data.status });
  } catch (err) {
    const detail = err.response?.data || err.message;
    console.error("Extract error:", JSON.stringify(detail, null, 2));
    const msg = typeof detail === "object" ? (detail.message || detail.error || JSON.stringify(detail)) : String(detail);
    res.status(500).json({ error: msg });
  }
});

// ── GET /api/jobs/:id ─ Poll job status and get results ─────────────────────
app.get("/api/jobs/:id", async (req, res) => {
  try {
    const token = await getAccessToken();
    const response = await axios.get(
      `${DOX.apiBaseUrl}${DOX.restPath}/document/jobs/${req.params.id}`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 30000 }
    );
    res.json(response.data);
  } catch (err) {
    console.error("Job poll error:", err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.message || err.message });
  }
});

// ── GET /api/dox-documents ─ List recent DOX documents for import ─────────────
app.get("/api/dox-documents", async (req, res) => {
  try {
    const token = await getAccessToken();
    const response = await axios.get(
      `${DOX.apiBaseUrl}${DOX.restPath}/document/jobs?clientId=default&limit=50`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }
    );
    const jobs = (response.data.results || []).map(j => ({
      id: j.id,
      fileName: j.fileName,
      status: j.status,
      created: j.created,
      documentType: j.documentType,
      schemaName: j.schemaName || "",
      itemCount: (j.extraction?.lineItems || []).length
    }));
    res.json(jobs);
  } catch (err) {
    console.error("DOX documents error:", err.response?.data || err.message);
    res.status(500).json({ error: "Failed to list DOX documents" });
  }
});

// ── GET /api/dox-import/:id ─ Import a DOX job's extraction results ──────────
app.get("/api/dox-import/:id", async (req, res) => {
  try {
    const token = await getAccessToken();
    const response = await axios.get(
      `${DOX.apiBaseUrl}${DOX.restPath}/document/jobs/${req.params.id}`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 30000 }
    );
    res.json(response.data);
  } catch (err) {
    console.error("DOX import error:", err.response?.data || err.message);
    res.status(500).json({ error: err.response?.data?.message || err.message });
  }
});

// ── AI Core Configuration ────────────────────────────────────────────────────
const AICORE = {
  authUrl:      process.env.AICORE_AUTH_URL,
  apiUrl:       process.env.AICORE_API_URL,
  clientId:     process.env.AICORE_CLIENT_ID,
  clientSecret: process.env.AICORE_CLIENT_SECRET
};

let aicoreTokenCache = { token: null, expiresAt: 0 };

async function getAICoreToken() {
  if (aicoreTokenCache.token && Date.now() < aicoreTokenCache.expiresAt) {
    return aicoreTokenCache.token;
  }
  const response = await axios.post(
    `${AICORE.authUrl}/oauth/token`,
    qs.stringify({ grant_type: "client_credentials" }),
    {
      auth: { username: AICORE.clientId, password: AICORE.clientSecret },
      headers: { "Content-Type": "application/x-www-form-urlencoded" }
    }
  );
  aicoreTokenCache.token = response.data.access_token;
  aicoreTokenCache.expiresAt = Date.now() + (response.data.expires_in - 60) * 1000;
  return aicoreTokenCache.token;
}

// ── Shared LLM call helper (GPT-4o) ──────────────────────────────────────────
const LLM_DEPLOYMENT = "d61aa918e97c486c"; // gpt-4o
async function callLLM(systemMsg, userMsg, maxTokens, temperature) {
  const token = await getAICoreToken();
  const res = await axios.post(
    `${AICORE.apiUrl}/v2/inference/deployments/${LLM_DEPLOYMENT}/chat/completions?api-version=2024-05-01-preview`,
    {
      messages: [
        { role: "system", content: systemMsg },
        { role: "user", content: userMsg }
      ],
      max_tokens: maxTokens || 2000,
      temperature: temperature !== undefined ? temperature : 0.3
    },
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "AI-Resource-Group": "default"
      },
      timeout: 60000
    }
  );
  const content = res.data.choices?.[0]?.message?.content || "";
  // Detect HTML error response from AI Core
  if (content.trimStart().startsWith("<!")) {
    throw new Error("AI Core returned HTML - check credentials or deployment");
  }
  return content;
}

// ── POST /api/ai-match-doctype ─ Use LLM to match filename → docType/schema/template ──
app.post("/api/ai-match-doctype", express.json(), async (req, res) => {
  try {
    const { fileName, schemas, templates } = req.body;
    if (!fileName) return res.status(400).json({ error: "Missing fileName" });

    // Build concise option list for the LLM
    const schemaList = (schemas || []).map(s =>
      `  - id="${s.id}" name="${s.name}"${s.description ? ' desc="' + s.description + '"' : ''}`
    ).join("\n");
    const templateList = (templates || []).map(t =>
      `  - id="${t.id}" name="${t.name}" schemaId="${t.schemaId}"${t.schemaName ? ' schemaName="' + t.schemaName + '"' : ''}`
    ).join("\n");

    const prompt = `你是文件分類專家。用戶上傳了一個文件，請根據文件名從下面的 Schema 和 Template 下拉列表中選出最匹配的選項。

【上傳文件名】
"${fileName}"

【Schema 下拉列表】
${schemaList || "  (無可選項)"}

【Template 下拉列表】
${templateList || "  (無可選項)"}

【任務】
1. 分析文件名中的關鍵詞（如廠商名、文件類型、報價單/詢價單等），與 Schema 名稱和描述進行語義匹配，選出最相關的 Schema
2. 根據選定的 Schema，找到關聯的 Template（schemaId 一致的 Template）
3. 從文件名中提取乾淨的廠商名稱（去掉副檔名、括號備註如 pdf/Excel/Buyer 等）

【返回格式】
只返回 JSON，不要任何其他文字：
{"documentType":"custom","schemaId":"所選schema的id","templateId":"所選template的id","vendorName":"提取的廠商名稱"}

【規則】
- documentType 固定為 "custom"
- schemaId 和 templateId 必須從上面的列表中選取，不要編造
- 如果列表中沒有明顯匹配的項目，對應欄位留空字串 ""
- vendorName 只保留核心名稱，例如 "A-1廠商(pdf).pdf" → "A-1廠商"`;

    const text = await callLLM(
      "你是文件分類專家。根據文件名從 Schema/Template 下拉列表中選出最佳匹配。只返回合法 JSON。",
      prompt, 300, 0
    );

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return res.status(500).json({ error: "AI returned no JSON" });
    }
    const result = JSON.parse(jsonMatch[0]);
    console.log("AI match-doctype:", fileName, "→", JSON.stringify(result));
    res.json(result);
  } catch (err) {
    let detail = err.response?.data || err.message;
    // AI Core may return HTML (e.g. OAuth error page) — extract useful text
    if (typeof detail === "string" && detail.trimStart().startsWith("<!")) {
      detail = "AI Core returned HTML instead of JSON (check AICORE credentials and deployment)";
    }
    console.error("AI match-doctype error:", typeof detail === "object" ? JSON.stringify(detail) : detail);
    res.status(500).json({ error: typeof detail === "object" ? JSON.stringify(detail) : String(detail) });
  }
});

// ── POST /api/ai-categorize ─ Auto-categorize comparison rows ────────────────
app.post("/api/ai-categorize", express.json({ limit: "20mb" }), async (req, res) => {
  try {
    const { rows } = req.body;
    if (!rows || rows.length === 0) return res.status(400).json({ error: "No rows" });

    // Send condensed row list to AI
    const rowList = rows.slice(0, 150).map(r =>
      `[${r.idx}] ${r.product || ""}|${r.spec || ""}`
    ).join("\n");

    const prompt = `以下是一份 RFQ 報價對比表中的品項列表（格式：[行號] 品名|規格）：

${rowList}

請將每個品項進行兩級分類：
1. 大類：「土建裝修類」或「電線電纜類」（依據品項性質判斷）
2. 小類：在大類下細分，例如土建裝修類下有「土建工程」「空調工程」「消防工程」等；電線電纜類下有「電力電纜」「控制電纜」「配電設備」等

返回 JSON：
{"categories":[{"name":"大類 > 小類","majorCategory":"大類名稱","rowIndices":[1,2,3]}]}

規則：
- name 格式為「大類 > 小類」，例如「土建裝修類 > 空調工程」
- majorCategory 只填「土建裝修類」或「電線電纜類」
- 每個行號只歸一個小類
- 依照品項的性質歸類，類別名稱用中文
- 只返回 JSON`;

    const text = await callLLM("你是採購工程師，擅長工程品項分類。只返回JSON。", prompt, 2000, 0);
    let jsonStr = (text.match(/\{[\s\S]*\}/) || [""])[0];
    // Fix truncated JSON
    const opens = (jsonStr.match(/[\[{]/g) || []).length;
    const closes = (jsonStr.match(/[\]}]/g) || []).length;
    for (let i = 0; i < opens - closes; i++) jsonStr += jsonStr.lastIndexOf("[") > jsonStr.lastIndexOf("{") ? "]" : "}";
    const result = JSON.parse(jsonStr);
    res.json(result);
  } catch (err) {
    const detail = err.response?.data || err.message;
    res.status(500).json({ error: typeof detail === "object" ? JSON.stringify(detail) : String(detail) });
  }
});

// ── POST /api/ai-normalize ─ Normalize item names across vendors ──────────────
app.post("/api/ai-normalize", express.json({ limit: "20mb" }), async (req, res) => {
  try {
    const { vendors } = req.body;
    if (!vendors || vendors.length === 0) {
      return res.status(400).json({ error: "No vendor data" });
    }

    // Build item list per vendor for the prompt (limit to first 80 per vendor)
    const vendorItems = vendors.map(v => {
      const items = (v.items || []).slice(0, 80).map((item, i) => {
        const fields = [
          item.Product_Name || "",
          item.Specification || "",
          item.Dimension || "",
          item.Unit || "",
          item.Currency || "",
          item.Unit_Price != null ? String(item.Unit_Price) : "",
          item.Qty != null ? String(item.Qty) : "",
          item.Remark || ""
        ];
        return `[${i}] ${fields.join("|")}`;
      }).join("\n");
      return `【${v.name}】(${(v.items||[]).length} items)\n${items}`;
    }).join("\n\n");

    const prompt = `你是採購物料標準化專家。以下是多個廠商的報價品項列表。
每行格式：[序號] 品名|規格|尺寸|計量單位|幣別|單價|數量|備註
不同廠商可能用不同描述指同一物料。

${vendorItems}

【任務】
請根據以下維度綜合判斷，將相同或相似的物料歸為同一組：
1. 品名（核心匹配依據，同義詞/簡寫/中英文應視為相同）
2. 規格 & 尺寸（型號、尺寸相近或相同）
3. 計量單位（相同單位的更可能是同一物料）
4. 備註（補充描述可輔助判斷）

只歸類在多個廠商中都出現的相似品項，單一廠商獨有的品項不需要歸類。
每個分組必須包含來自至少兩個不同廠商的品項，嚴禁將同一廠商的品項歸在同一組。

【返回格式】
只返回 JSON，不要任何其他文字：
{"groups":[{"standardName":"統一名稱","items":[{"vendor":"廠商名","index":序號}]}]}

【規則】
- standardName 直接使用其中一個廠商的原始品名（選最清晰完整的那個），不要發明新名稱
- 品名相近但規格明顯不同的，應視為不同物料，不要合併
- 同一廠商的品項不得出現在同一分組（每個分組內每家廠商最多出現一次）
- 備註（如「變壓器一次」「變壓器二次」）不同代表是不同品項，不要合併
- 只返回 JSON`;

    const text = await callLLM("你是採購物料標準化專家，擅長將不同廠商的相似物料歸類。只返回合法JSON。", prompt, 4000, 0);
    let jsonStr = (text.match(/\{[\s\S]*\}/) || [""])[0];
    // Fix truncated JSON: close unclosed arrays/objects
    const opens = (jsonStr.match(/[\[{]/g) || []).length;
    const closes = (jsonStr.match(/[\]}]/g) || []).length;
    for (let i = 0; i < opens - closes; i++) jsonStr += jsonStr.lastIndexOf("[") > jsonStr.lastIndexOf("{") ? "]" : "}";
    let result;
    try {
      result = JSON.parse(jsonStr);
    } catch (e) {
      console.error("AI normalize JSON parse error:", e.message, "\nRaw:", text.substring(0, 500));
      return res.status(500).json({ error: "AI returned invalid JSON: " + e.message });
    }
    // Filter out groups where all items are from the same vendor
    if (result.groups) {
      result.groups = result.groups.filter(g => {
        const vendors = new Set((g.items || []).map(it => it.vendor));
        return vendors.size >= 2;
      });
    }
    res.json(result);
  } catch (err) {
    const detail = err.response?.data || err.message;
    console.error("AI normalize error:", typeof detail === "object" ? JSON.stringify(detail) : detail);
    res.status(500).json({ error: typeof detail === "object" ? JSON.stringify(detail) : String(detail) });
  }
});

// ── POST /api/ai-transform ─ Transform vendor data based on user prompt ───────
app.post("/api/ai-transform", express.json({ limit: "20mb" }), async (req, res) => {
  try {
    const { vendors, rows, userPrompt } = req.body;
    if (!vendors || !userPrompt) {
      return res.status(400).json({ error: "Need vendors and prompt" });
    }

    // Build comparison table view for AI (same as what user sees)
    const vendorNames = vendors.map(v => v.name);
    const tableRows = (rows || []).map((r, i) => {
      const prices = vendorNames.map(vn => {
        const p = r.prices && r.prices[vn];
        return p ? `${vn}:${p.price || "N/A"}` : `${vn}:-`;
      }).join("|");
      return `[${r.idx || i+1}] ${r.product || ""}|${r.spec || ""}|${r.unit || ""}|${prices}`;
    }).join("\n");

    const prompt = `以下是廠商報價對比表格（格式：[行號] 品名|規格|單位|各廠商單價）：

${tableRows}

用戶要求：${userPrompt}

請返回修改指令 JSON，行號對應上面的 [行號]：
{"actions":[
  {"type":"merge","rowIndices":[48,49,50],"mergedName":"合併後品名","mergedSpec":"合併後規格"},
  {"type":"delete","rowIndices":[5,6]},
  {"type":"rename","rowIndex":3,"newName":"新品名"}
]}

規則：
- merge：將對比表中指定行號的品項合併為一項（所有廠商的對應品項都合併）
- delete：刪除指定行
- rename：重命名品名
- rowIndices/rowIndex 對應的是表格中 [行號]
- 只返回 JSON`;

    const text = await callLLM("你是數據處理專家。根據用戶指令生成修改操作JSON。只返回JSON。", prompt, 2000, 0);
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return res.status(500).json({ error: "AI did not return valid JSON" });
    }
    const instructions = JSON.parse(jsonMatch[0]);
    const actions = instructions.actions || [];
    const summaryLines = [];

    // Build idx-to-row mapping
    const rowByIdx = {};
    (rows || []).forEach(r => { rowByIdx[r.idx] = r; });

    for (const action of actions) {
      if (action.type === "merge" && action.rowIndices && action.rowIndices.length > 1) {
        const targetRows = action.rowIndices.map(i => rowByIdx[i]).filter(Boolean);
        if (targetRows.length < 2) continue;
        const baseRow = targetRows[0];
        const mergedName = action.mergedName || baseRow.product;
        const mergedSpec = action.mergedSpec || baseRow.spec;
        summaryLines.push(`合併行 ${action.rowIndices.join(",")} → "${mergedName}"`);

        // For each vendor, merge the corresponding items
        for (const vendor of vendors) {
          const itemsToMerge = targetRows.map(r => {
            return (vendor.items || []).find(item =>
              (item.Product_Name || "") === (r.product || "") &&
              (item.Specification || "") === (r.spec || "")
            );
          }).filter(Boolean);

          if (itemsToMerge.length > 1) {
            const base = { ...itemsToMerge[0] };
            base.Product_Name = mergedName;
            base.Specification = mergedSpec;
            base.Amount = itemsToMerge.reduce((s, it) => s + (parseFloat(it.Amount) || 0), 0);
            base.Qty = itemsToMerge.reduce((s, it) => s + (parseFloat(it.Qty) || 0), 0);
            // Remove old items and insert merged
            for (let i = 1; i < itemsToMerge.length; i++) {
              const idx = vendor.items.indexOf(itemsToMerge[i]);
              if (idx >= 0) vendor.items.splice(idx, 1);
            }
            const baseIdx = vendor.items.indexOf(itemsToMerge[0]);
            if (baseIdx >= 0) vendor.items[baseIdx] = base;
          }
        }
      } else if (action.type === "delete" && action.rowIndices) {
        summaryLines.push(`刪除行 ${action.rowIndices.join(",")}`);
        const delRows = action.rowIndices.map(i => rowByIdx[i]).filter(Boolean);
        for (const vendor of vendors) {
          for (const r of delRows) {
            const idx = (vendor.items || []).findIndex(item =>
              (item.Product_Name || "") === (r.product || "") &&
              (item.Specification || "") === (r.spec || "")
            );
            if (idx >= 0) vendor.items.splice(idx, 1);
          }
        }
      } else if (action.type === "rename" && action.rowIndex !== undefined) {
        const r = rowByIdx[action.rowIndex];
        if (r) {
          summaryLines.push(`重命名行 ${action.rowIndex}: "${r.product}" → "${action.newName}"`);
          for (const vendor of vendors) {
            const item = (vendor.items || []).find(it =>
              (it.Product_Name || "") === (r.product || "") &&
              (it.Specification || "") === (r.spec || "")
            );
            if (item) item.Product_Name = action.newName;
          }
        }
      }
    }

    // Update counts
    for (const vendor of vendors) {
      vendor.itemCount = (vendor.items || []).length;
      vendor.totalAmount = (vendor.items || []).reduce((s, it) => s + (parseFloat(it.Amount) || 0), 0);
    }

    res.json({ vendors, actionsApplied: actions.length, actionsSummary: summaryLines.join("\n") });
  } catch (err) {
    const detail = err.response?.data || err.message;
    console.error("AI transform error:", typeof detail === "object" ? JSON.stringify(detail) : detail);
    res.status(500).json({ error: typeof detail === "object" ? JSON.stringify(detail) : String(detail) });
  }
});

// ── Session store for AI analysis conversations ───────────────────────────────
const analysisSessions = new Map(); // sessionId → { messages: [], createdAt }
setInterval(() => {
  const expiry = Date.now() - 3600000; // expire after 1 hour
  for (const [id, s] of analysisSessions) {
    if (s.createdAt < expiry) analysisSessions.delete(id);
  }
}, 300000);

// ── POST /api/ai-analyze ─ Full analysis + create session ────────────────────
app.post("/api/ai-analyze", async (req, res) => {
  try {
    const { vendors, userPrompt } = req.body;
    if (!vendors || vendors.length < 2) {
      return res.status(400).json({ error: "Need at least 2 vendors" });
    }

    // Build FULL vendor data (no item limit)
    const vendorSummaries = vendors.map(v => {
      const items = (v.items || []).map(item =>
        `${item.Product_Name || ""}|${item.Specification || ""}|${item.Unit || ""}|Price:${item.Unit_Price || "N/A"}|Qty:${item.Qty || "N/A"}|Amount:${item.Amount || "N/A"}`
      ).join("\n");
      return `【${v.name}】(${v.source}, ${v.itemCount} 品項, 總價: ${v.totalAmount > 0 ? v.totalAmount.toLocaleString() : "N/A"} TWD)\n${items}`;
    }).join("\n\n");

    const userInstruction = userPrompt
      ? `\n\n用戶特別指令：${userPrompt}\n請優先按照用戶指令處理數據後再進行分析。`
      : "";

    const userMsg = `以下是多個廠商對同一個RFQ的完整報價資料：\n\n${vendorSummaries}${userInstruction}\n\n請用繁體中文分析，包含：\n1. **廠商總覽**：品項數量和總價對比\n2. **價格分析**：差異大的品項，最有競爭力的廠商\n3. **覆蓋度分析**：是否有廠商缺少關鍵品項\n4. **風險提示**：異常高低價\n5. **採購建議**：推薦廠商或分項採購策略\n\n請簡潔明瞭，重點突出。`;

    const token = await getAICoreToken();
    const systemMsg = "你是一位專業的採購分析師，擅長RFQ報價對比分析。請用繁體中文回覆。";
    const messages = [
      { role: "system", content: systemMsg },
      { role: "user", content: userMsg }
    ];

    const llmRes = await axios.post(
      `${AICORE.apiUrl}/v2/inference/deployments/${LLM_DEPLOYMENT}/chat/completions?api-version=2024-05-01-preview`,
      { messages, max_tokens: 3000, temperature: 0.3 },
      { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "AI-Resource-Group": "default" }, timeout: 90000 }
    );
    const answer = llmRes.data.choices?.[0]?.message?.content || "";

    // Save session with full conversation history
    const sessionId = `session_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    analysisSessions.set(sessionId, {
      messages: [...messages, { role: "assistant", content: answer }],
      createdAt: Date.now()
    });

    res.json({ analysis: answer, sessionId });
  } catch (err) {
    const detail = err.response?.data || err.message;
    console.error("AI analyze error:", typeof detail === "object" ? JSON.stringify(detail) : detail);
    res.status(500).json({ error: typeof detail === "object" ? JSON.stringify(detail) : String(detail) });
  }
});

// ── POST /api/ai-chat ─ Follow-up question using existing session ─────────────
app.post("/api/ai-chat", async (req, res) => {
  try {
    const { sessionId, message } = req.body;
    if (!sessionId || !message) return res.status(400).json({ error: "Need sessionId and message" });

    const session = analysisSessions.get(sessionId);
    if (!session) return res.status(404).json({ error: "Session expired. Please re-run analysis." });

    session.messages.push({ role: "user", content: message });

    const token = await getAICoreToken();
    const llmRes = await axios.post(
      `${AICORE.apiUrl}/v2/inference/deployments/${LLM_DEPLOYMENT}/chat/completions?api-version=2024-05-01-preview`,
      { messages: session.messages, max_tokens: 2000, temperature: 0.3 },
      { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "AI-Resource-Group": "default" }, timeout: 60000 }
    );
    const answer = llmRes.data.choices?.[0]?.message?.content || "";
    session.messages.push({ role: "assistant", content: answer });

    res.json({ answer });
  } catch (err) {
    const detail = err.response?.data || err.message;
    res.status(500).json({ error: typeof detail === "object" ? JSON.stringify(detail) : String(detail) });
  }
});

// ── POST /api/extract-pdf-vision ─ Extract PDF via GPT-4o Vision ─────────────
app.post("/api/extract-pdf-vision", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });

  const ext = path.extname(req.file.originalname) || ".pdf";
  const tmpFile = path.join(os.tmpdir(), `vision_pdf_${Date.now()}${ext}`);

  try {
    fs.writeFileSync(tmpFile, req.file.buffer);

    // Convert PDF pages to base64 images via Python/pymupdf
    const pyScript = `
import fitz, base64, json, sys
doc = fitz.open(sys.argv[1])
pages = []
for i in range(len(doc)):
    page = doc[i]
    pix = page.get_pixmap(dpi=150)
    b64 = base64.b64encode(pix.tobytes('png')).decode('ascii')
    pages.append(b64)
doc.close()
with open(sys.argv[2], 'w') as f:
    json.dump(pages, f)
`;
    const pyTmpFile = path.join(os.tmpdir(), `vision_py_${Date.now()}.py`);
    const jsonOutFile = path.join(os.tmpdir(), `vision_out_${Date.now()}.json`);
    fs.writeFileSync(pyTmpFile, pyScript);

    const { execFileSync } = require("child_process");
    execFileSync("python", [pyTmpFile, tmpFile, jsonOutFile], {
      timeout: 30000,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" }
    });
    fs.unlinkSync(pyTmpFile);
    fs.unlinkSync(tmpFile);

    const pageImages = JSON.parse(fs.readFileSync(jsonOutFile, "utf8"));
    fs.unlinkSync(jsonOutFile);
    const token = await getAICoreToken();
    const deploymentUrl = `${AICORE.apiUrl}/v2/inference/deployments/${LLM_DEPLOYMENT}`; // gpt-4o

    // Process all pages with GPT-4o Vision
    const allItems = [];
    for (let i = 0; i < pageImages.length; i++) {
      const llmRes = await axios.post(
        `${deploymentUrl}/chat/completions?api-version=2024-05-01-preview`,
        {
          messages: [
            { role: "system", content: "你是專業的文件數據提取助手。從報價單圖片中提取表格數據，返回JSON。" },
            { role: "user", content: [
              { type: "text", text: `請提取第${i+1}頁報價單表格數據。返回JSON格式：{"items":[{"品名":"","材質":"","規格":"","尺寸":"","單位":"","幣別":"","單價":"","數量":"","金額":"","備註":""}]}。跳過空行和分類標題行(如"壹、電能廚房...")。只返回有具體產品/材料的行。只返回JSON，不要其他文字。` },
              { type: "image_url", image_url: { url: "data:image/png;base64," + pageImages[i] } }
            ]}
          ],
          max_tokens: 4000,
          temperature: 0
        },
        {
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            "AI-Resource-Group": "default"
          },
          timeout: 120000
        }
      );

      const content = llmRes.data.choices?.[0]?.message?.content || "";
      // Extract JSON from response (may be wrapped in ```json ... ```)
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]);
          if (parsed.items) allItems.push(...parsed.items);
        } catch (e) { /* skip unparseable page */ }
      }
    }

    // Normalize to sheets format (same as Excel extraction)
    const columns = new Set();
    allItems.forEach(item => Object.keys(item).forEach(k => {
      if (item[k] && item[k] !== "") columns.add(k);
    }));

    res.json({
      source: "gpt4o-vision",
      sheets: [{
        name: req.file.originalname,
        headerFields: [],
        lineItems: allItems,
        columns: Array.from(columns),
        markdown: ""
      }]
    });
  } catch (err) {
    try { fs.unlinkSync(tmpFile); } catch (_) {}
    console.error("PDF Vision error:", err.response?.data || err.message);
    const detail = err.response?.data || err.message;
    res.status(500).json({ error: typeof detail === "object" ? JSON.stringify(detail) : String(detail) });
  }
});

// ── POST /api/extract-excel ─ Convert Excel via markitdown Python script ─────
const PYTHON = process.env.PYTHON_CMD || "python";
const EXCEL_SCRIPT = path.join(__dirname, "excel_extract.py");

app.post("/api/extract-excel", upload.single("file"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });

  // Fire-and-forget: upload to DOX for audit trail
  const excelOriginalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  (async () => {
    try {
      const token = await getAccessToken();
      const form = new FormData();
      form.append("file", req.file.buffer, {
        filename: excelOriginalName,
        contentType: req.file.mimetype
      });
      form.append("options", JSON.stringify({
        schemaId: "d75eb5a4-950b-46f2-b4f8-11c5dcf0c83f",
        clientId: "default",
        documentType: "custom"
      }));
      await axios.post(
        `${DOX.apiBaseUrl}${DOX.restPath}/document/jobs`,
        form,
        {
          headers: { Authorization: `Bearer ${token}`, ...form.getHeaders() },
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
          timeout: 30000
        }
      );
      console.log("Excel uploaded to DOX for audit:", excelOriginalName);
    } catch (e) {
      console.warn("DOX audit upload failed (non-blocking):", e.message);
    }
  })();

  // Main extraction via markitdown
  const ext = path.extname(req.file.originalname) || ".xlsx";
  const tmpFile = path.join(os.tmpdir(), `dox_excel_${Date.now()}${ext}`);

  fs.writeFile(tmpFile, req.file.buffer, (writeErr) => {
    if (writeErr) return res.status(500).json({ error: "Failed to save temp file" });

    execFile(PYTHON, ["-X", "utf8", EXCEL_SCRIPT, tmpFile], { timeout: 60000, encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } }, (err, stdout, stderr) => {
      fs.unlink(tmpFile, () => {}); // cleanup regardless

      if (err) {
        console.error("Excel extract error:", stderr || err.message);
        return res.status(500).json({ error: stderr || err.message });
      }

      try {
        const result = JSON.parse(stdout);
        if (result.error) return res.status(500).json(result);
        res.json(result);
      } catch (parseErr) {
        console.error("Failed to parse Python output:", stdout);
        res.status(500).json({ error: "Invalid output from Excel extractor" });
      }
    });
  });
});

// ── Start ────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`DOX Proxy running on http://localhost:${PORT}`));
