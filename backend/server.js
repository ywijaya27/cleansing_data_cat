/**
 * =============================================================================
 * AI Material Master Cleansing, Duplicate Review & Similarity System
 * Backend REST API (Node.js & Express)
 * =============================================================================
 */

const express = require('express');
const cors = require('cors');
const morgan = require('morgan');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const multer = require('multer');
const XLSX = require('xlsx');
require('dotenv').config();

const AccessPolicy = require('../js/access-policy');
const sessions = new Map();
const app = express();
const PORT = process.env.PORT || 5000;

// Konfigurasi Multer untuk upload berkas ke memori
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 } // Maksimal 50MB
});

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(morgan('dev'));

// Supabase Configuration
let SUPABASE_URL = (process.env.SUPABASE_URL || 'https://tayybadwfypmedjixemd.supabase.co').replace(/\/$/, '');
let SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

// Gemini Configuration
const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';
const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const LEGACY_GEMINI_MODEL_MAP = {
  'gemini-2.5-flash': 'gemini-3.8-flash',
  'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-2.5-pro': 'gemini-3.1-pro-preview',
  'gemini-2.0-flash': 'gemini-3.8-flash',
  'gemini-2.0-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-1.5-flash': 'gemini-3.8-flash',
  'gemini-1.5-pro': 'gemini-3.8-flash'
};

function normalizeGeminiModel(model) {
  const clean = String(model || '').trim().replace(/^models\//i, '');
  if (!clean) return DEFAULT_GEMINI_MODEL;
  return LEGACY_GEMINI_MODEL_MAP[clean.toLowerCase()] || clean;
}

const MATERIAL_ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    standard_noun: { type: 'string' },
    standard_modifier: { type: 'string' },
    standard_manufacturer: { type: 'string' },
    standard_part_number: { type: 'string' },
    extracted_attributes: {
      type: 'object',
      properties: {
        size: { type: 'string' },
        material: { type: 'string' },
        class_or_rating: { type: 'string' },
        connection_or_type: { type: 'string' }
      },
      required: ['size', 'material', 'class_or_rating', 'connection_or_type']
    },
    cross_field_validations: {
      type: 'object',
      properties: {
        uom_valid: { type: 'boolean' },
        uom_assessment: { type: 'string' },
        suggested_uom: { type: 'string' },
        material_group_valid: { type: 'boolean' },
        group_assessment: { type: 'string' }
      },
      required: ['uom_valid', 'uom_assessment', 'suggested_uom', 'material_group_valid', 'group_assessment']
    },
    compliance_score: { type: 'integer' },
    compliance_status: { type: 'string', enum: ['COMPLIANT', 'WARNING', 'NON_COMPLIANT'] },
    detected_issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field: { type: 'string' },
          severity: { type: 'string', enum: ['CRITICAL', 'WARNING', 'INFO'] },
          message: { type: 'string' }
        },
        required: ['field', 'severity', 'message']
      }
    },
    suggested_catalog_description: { type: 'string' },
    engineering_reasoning: { type: 'string' }
  },
  required: [
    'standard_noun',
    'standard_modifier',
    'standard_manufacturer',
    'standard_part_number',
    'extracted_attributes',
    'cross_field_validations',
    'compliance_score',
    'compliance_status',
    'detected_issues',
    'suggested_catalog_description',
    'engineering_reasoning'
  ]
};

function extractInteractionText(jsonRes) {
  if (!jsonRes || typeof jsonRes !== 'object') return '';
  if (Array.isArray(jsonRes.steps)) {
    for (let i = jsonRes.steps.length - 1; i >= 0; i--) {
      const step = jsonRes.steps[i];
      if (step && step.type === 'model_output' && Array.isArray(step.content)) {
        const joined = step.content
          .filter(c => c && c.type === 'text' && typeof c.text === 'string')
          .map(c => c.text)
          .join('');
        if (joined) return joined;
      }
    }
  }
  if (Array.isArray(jsonRes.outputs)) {
    for (let i = jsonRes.outputs.length - 1; i >= 0; i--) {
      const out = jsonRes.outputs[i];
      if (out && typeof out.text === 'string' && out.text) return out.text;
    }
  }
  return '';
}

let GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
let GEMINI_MODEL = normalizeGeminiModel(process.env.GEMINI_MODEL);

function maskSecretKey(k) {
  if (!k) return '';
  k = String(k).trim();
  if (k.length <= 8) return '••••••••';
  return k.substring(0, 6) + '••••••••••••' + k.substring(k.length - 4);
}

/**
 * Standard API Response Envelope
 */
function apiResponse(res, statusCode, success, data = null, message = '') {
  return res.status(statusCode).json({
    success,
    data,
    message
  });
}

/**
 * Supabase HTTP Client Helper
 */
async function supabaseFetch(endpoint, options = {}) {
  if (!SUPABASE_URL) {
    throw new Error('Supabase URL belum dikonfigurasi.');
  }

  const url = `${SUPABASE_URL}/rest/v1/${endpoint.replace(/^\//, '')}`;
  const headers = {
    'apikey': SUPABASE_KEY,
    'Authorization': `Bearer ${SUPABASE_KEY}`,
    'Content-Type': 'application/json',
    'Prefer': options.prefer || 'return=representation',
    ...(options.headers || {})
  };

  const response = await fetch(url, {
    method: options.method || 'GET',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  if (!response.ok) {
    const errorText = await response.text();
    let parsedError;
    try {
      parsedError = JSON.parse(errorText);
    } catch (_) {
      parsedError = { message: errorText };
    }
    throw new Error(parsedError.message || `Supabase Error (${response.status}): ${response.statusText}`);
  }

  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch (_) {
    return text;
  }
}

/**
 * Helper SHA-256 Password Hash
 */
function hashPassword(pass) {
  return crypto.createHash('sha256').update(String(pass || '')).digest('hex');
}

/**
 * Helper Standardisasi String Material
 */
function cleanText(v) {
  return String(v || '').trim();
}

function cleanPartNumber(v) {
  return String(v || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

// =============================================================================
// ROUTES: STATUS & KONEKSI
// =============================================================================

// Every API request is authorized before its route handler.
app.use('/api', async (req, res, next) => {
  try {
    const routes = {
      'GET /status': 'getAppStatus', 'POST /auth/login': 'loginUser',
      'GET /auth/access-control': 'getSystemAccessControl', 'GET /auth/session': 'getSession',
      'POST /auth/logout': 'logoutUser', 'GET /materials/dashboard-summary': 'getDashboardData',
      'GET /materials': 'getMaterials', 'GET /consistency/materials': 'getConsistencyMaterials',
      'POST /consistency/export-authorization': 'authorizeConsistencyExport',
      'POST /upload': 'uploadMaterials', 'GET /upload/history': 'getUploadHistory',
      'POST /duplicates/run-ai': 'runAICleansingAnalysis', 'GET /duplicates': 'getDuplicateCandidates',
      'POST /duplicates/decision': 'saveDuplicateDecision', 'GET /similarity': 'getSimilarMaterials',
      'GET /reports/approved-duplicates': 'getApprovedDuplicatesReport',
      'POST /settings/supabase': 'setupSupabaseConfig', 'POST /settings/test-connection': 'testSupabaseConnection',
      'POST /settings/gemini': 'setupGeminiConfig', 'GET /settings/gemini/status': 'getGeminiStatus',
      'POST /settings/gemini/test': 'testGeminiConnection',
      'POST /ai/analyze-material': 'analyzeMaterialWithGemini', 'POST /ai/analyze-batch': 'analyzeBatchMaterialsWithGemini',
      'GET /users': 'getUserManagementData', 'POST /users': 'saveAppUser', 'POST /users/permissions': 'saveRolePermissions'
    };
    const action = req.method === 'DELETE' && /^\/users\/[^/]+$/.test(req.path)
      ? 'deleteAppUser' : routes[req.method + ' ' + req.path];
    if (!action) return apiResponse(res, 404, false, null, 'Endpoint tidak dikenal.');
    const token = (req.headers.authorization || '').replace(/^Bearer /, '');
    if (action === 'logoutUser') { sessions.delete(token); return apiResponse(res, 200, true, null, 'Sesi diakhiri.'); }
    let actor = { role: 'GUEST', username: 'guest', permissions: {} };
    if (token && action !== 'loginUser') {
      const session = sessions.get(token);
      if (!session || session.expiresAt <= Date.now()) {
        sessions.delete(token);
        return apiResponse(res, 401, false, null, 'Sesi berakhir. Silakan login kembali.');
      }
      const users = await supabaseFetch(`app_users?id=eq.${encodeURIComponent(session.id)}&is_active=eq.true&select=id,username,full_name,role&limit=1`);
      if (!users?.length) return apiResponse(res, 401, false, null, 'Akun tidak aktif.');
      actor = { ...users[0], token };
    }
    const roles = await supabaseFetch(`app_role_permissions?role=eq.${encodeURIComponent(actor.role)}&limit=1`);
    actor.permissions = AccessPolicy.normalize(actor.role, roles?.[0] || {});
    if (!AccessPolicy.allows(actor.role, actor.permissions, action, ['', req.body?.decision])) {
      return apiResponse(res, 403, false, null, 'Akses ditolak. Anda tidak memiliki izin untuk tindakan ini.');
    }
    req.actor = actor;
    if (action === 'getSession') return apiResponse(res, 200, true, actor, 'Sesi diverifikasi.');
    if (action === 'authorizeConsistencyExport') return apiResponse(res, 200, true);
    return next();
  } catch (error) {
    // Status and login must remain usable while diagnosing initial setup.
    if (['/status', '/auth/login'].includes(req.path)) return next();
    return apiResponse(res, 503, false, null, 'Tidak dapat memverifikasi hak akses.');
  }
});

app.get('/api/consistency/materials', async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(1000, Math.max(1, Number(req.query.limit) || 100));
    const rows = await supabaseFetch(`material_raw?select=*&order=created_at.desc,id.desc&limit=${pageSize}&offset=${(page - 1) * pageSize}`);
    return apiResponse(res, 200, true, { rows: rows || [], page, pageSize });
  } catch (error) { return apiResponse(res, 500, false, null, error.message); }
});

app.get('/api/status', async (req, res) => {
  try {
    const hasConfig = Boolean(SUPABASE_URL && SUPABASE_KEY && SUPABASE_KEY !== 'PASTE_SERVICE_ROLE_KEY_ANDA_DI_SINI');
    let connectionOk = false;
    let connMessage = 'Supabase belum dikonfigurasi.';

    if (hasConfig) {
      try {
        await supabaseFetch('material_raw?select=id&limit=1');
        connectionOk = true;
        connMessage = 'Terhubung ke Supabase PostgreSQL.';
      } catch (err) {
        connMessage = 'Koneksi gagal: ' + err.message;
      }
    }

    const isGeminiConfigured = Boolean(GEMINI_API_KEY && GEMINI_API_KEY.length >= 20);

    return apiResponse(res, 200, true, {
      configured: hasConfig && connectionOk,
      connectionOk,
      url: SUPABASE_URL,
      connMessage,
      gemini: {
        configured: isGeminiConfigured,
        model: GEMINI_MODEL,
        maskedKey: isGeminiConfigured ? maskSecretKey(GEMINI_API_KEY) : ''
      },
      version: '2.0.0-github'
    }, 'Status sistem dimuat.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

app.post('/api/settings/supabase', async (req, res) => {
  try {
    const { url, key } = req.body;
    if (!url) return apiResponse(res, 400, false, null, 'URL Supabase wajib diisi.');
    if (!key) return apiResponse(res, 400, false, null, 'Service Role Key wajib diisi.');

    SUPABASE_URL = url.replace(/\/$/, '');
    SUPABASE_KEY = key;

    // Tes koneksi
    await supabaseFetch('material_raw?select=id&limit=1');

    return apiResponse(res, 200, true, { url: SUPABASE_URL }, 'Konfigurasi Supabase berhasil disimpan.');
  } catch (error) {
    return apiResponse(res, 500, false, null, 'Gagal mengonfigurasi: ' + error.message);
  }
});

app.post('/api/settings/test-connection', async (req, res) => {
  try {
    await supabaseFetch('material_raw?select=id&limit=1');
    return apiResponse(res, 200, true, null, 'Koneksi ke Supabase PostgreSQL BERHASIL!');
  } catch (error) {
    return apiResponse(res, 500, false, null, 'Uji koneksi gagal: ' + error.message);
  }
});

// =============================================================================
// GEMINI AI INTEGRATION ROUTES
// =============================================================================

async function callGeminiInteractions(apiKey, model, prompt, systemInstruction, isJson = true) {
  const resolvedModel = normalizeGeminiModel(model);
  const payload = {
    model: resolvedModel,
    input: prompt,
    store: false
  };

  if (systemInstruction) {
    payload.system_instruction = systemInstruction;
  }
  if (isJson) {
    payload.response_format = {
      type: 'text',
      mime_type: 'application/json',
      schema: MATERIAL_ANALYSIS_SCHEMA
    };
  }

  const response = await fetch(GEMINI_INTERACTIONS_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey
    },
    body: JSON.stringify(payload)
  });

  const rawText = await response.text();
  if (!response.ok) {
    let errMessage = rawText;
    try {
      const errObj = JSON.parse(rawText);
      if (errObj.error && errObj.error.message) errMessage = errObj.error.message;
    } catch (_) {}
    throw new Error(`Gemini API Error (HTTP ${response.status}): ${errMessage}`);
  }

  const jsonRes = JSON.parse(rawText || '{}');
  const outText = extractInteractionText(jsonRes)
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!isJson) {
    return { ok: true, text: outText };
  }

  if (!outText) throw new Error('Gemini tidak mengembalikan output konten.');
  return JSON.parse(outText);
}

function buildMaterialPrompt(material) {
  const systemInstruction =
    'Anda adalah AI Senior Data Cleansing & Material Master Cataloguing Specialist (TEL SCS, NATO ACodP-1, MESC). ' +
    'Tugas Anda: audit konsistensi data material, verifikasi silang (cross-field validation), koreksi ejaan/singkatan standar migas/manufaktur, ' +
    'dan hasilkan rekomendasi deskripsi baku terstandarisasi. ' +
    'Kembalikan jawaban HANYA dalam format JSON murni sesuai skema yang diminta.';

  const userPrompt =
    'Analisis baris data material master berikut:\n' +
    JSON.stringify({
      material_code: material.material_code || material.id || '',
      raw_description: material.material_description || material.item_text_result || material.item_text || '',
      input_noun: material.major_name || material.noun || '',
      input_manufacturer: material.manufacturer || material.manufacture || '',
      input_part_number: material.part_number || material.part_no || '',
      input_uom: material.base_uom || material.uom || '',
      input_material_group: material.material_group || '',
      template_code: material.template_code || ''
    }, null, 2) +
    '\n\nHasilkan JSON dengan struktur persis seperti ini:\n' +
    '{\n' +
    '  "standard_noun": "NOUN BAKU DALAM HURUF BESAR (misal: VALVE, BEARING, GASKET, PUMP, CABLE, BOLT)",\n' +
    '  "standard_modifier": "MODIFIER UTAMA (misal: BALL, DEEP GROOVE, SPIRAL WOUND, CENTRIFUGAL)",\n' +
    '  "standard_manufacturer": "NAMA PABRIKAN RESMI BAKU (misal: KITZ, SKF, FISHER CONTROLS, SCHNEIDER ELECTRIC)",\n' +
    '  "standard_part_number": "PART NUMBER BAKU (bersihkan karakter anomali)",\n' +
    '  "extracted_attributes": {\n' +
    '    "size": "Dimensi/Ukuran (misal: 2 IN, 50 MM)",\n' +
    '    "material": "Bahan baku (misal: SS316, CS, ASTM A105)",\n' +
    '    "class_or_rating": "Rating/Kelas/Schedule (misal: CL 150, SCH 40)",\n' +
    '    "connection_or_type": "Tipe koneksi/ujung (misal: FLG RF, THD NPT)"\n' +
    '  },\n' +
    '  "cross_field_validations": {\n' +
    '    "uom_valid": true,\n' +
    '    "uom_assessment": "Penjelasan kesesuaian satuan ukur terhadap jenis barang",\n' +
    '    "suggested_uom": "Satuan standar (misal: EA, MTR, LTR, SET)",\n' +
    '    "material_group_valid": true,\n' +
    '    "group_assessment": "Penjelasan kesesuaian grup material terhadap Noun"\n' +
    '  },\n' +
    '  "compliance_score": 90,\n' +
    '  "compliance_status": "COMPLIANT|WARNING|NON_COMPLIANT",\n' +
    '  "detected_issues": [\n' +
    '    { "field": "nama_kolom", "severity": "CRITICAL|WARNING|INFO", "message": "Penjelasan detail masalah" }\n' +
    '  ],\n' +
    '  "suggested_catalog_description": "SUSUNAN STANDAR LENGKAP: NOUN, MODIFIER, KARAKTERISTIK, DIMENSI, MATERIAL, KELAS, MFR=..., P/N=...",\n' +
    '  "engineering_reasoning": "Penjelasan teknis ringkas pertimbangan kataloging Anda"\n' +
    '}';

  return { systemInstruction, userPrompt };
}

app.get('/api/settings/gemini/status', (req, res) => {
  const isConfigured = Boolean(GEMINI_API_KEY && GEMINI_API_KEY.length >= 20);
  GEMINI_MODEL = normalizeGeminiModel(GEMINI_MODEL);
  return apiResponse(res, 200, true, {
    configured: isConfigured,
    model: GEMINI_MODEL,
    maskedKey: isConfigured ? maskSecretKey(GEMINI_API_KEY) : ''
  }, isConfigured ? 'Gemini AI aktif terkonfigurasi di server.' : 'Gemini AI belum dikonfigurasi.');
});

app.post('/api/settings/gemini', async (req, res) => {
  try {
    let { apiKey, model } = req.body || {};
    apiKey = String(apiKey || '').trim();
    model = normalizeGeminiModel(model || GEMINI_MODEL);

    if (!apiKey && GEMINI_API_KEY) {
      GEMINI_MODEL = model;
      return apiResponse(res, 200, true, {
        configured: true,
        model: GEMINI_MODEL,
        maskedKey: maskSecretKey(GEMINI_API_KEY)
      }, 'Model Gemini berhasil diperbarui.');
    }

    if (!apiKey || apiKey.length < 20) {
      return apiResponse(res, 400, false, null, 'API Key Gemini tidak valid. Masukkan kunci yang diawali AIzaSy...');
    }

    // Uji API Key ke Gemini via Interactions API
    try {
      await callGeminiInteractions(apiKey, model, 'Balas hanya satu kata: READY', '', false);
    } catch (pingErr) {
      return apiResponse(res, 400, false, null, `Verifikasi API Key gagal: ${pingErr.message}`);
    }

    GEMINI_API_KEY = apiKey;
    GEMINI_MODEL = model;

    // Simpan juga ke file .env jika berada di development
    try {
      const envPath = path.resolve(__dirname, '.env');
      if (fs.existsSync(envPath)) {
        let content = fs.readFileSync(envPath, 'utf8');
        if (content.includes('GEMINI_API_KEY=')) {
          content = content.replace(/GEMINI_API_KEY=.*/g, `GEMINI_API_KEY=${apiKey}`);
        } else {
          content += `\nGEMINI_API_KEY=${apiKey}`;
        }
        if (content.includes('GEMINI_MODEL=')) {
          content = content.replace(/GEMINI_MODEL=.*/g, `GEMINI_MODEL=${model}`);
        } else {
          content += `\nGEMINI_MODEL=${model}`;
        }
        fs.writeFileSync(envPath, content);
      }
    } catch (_) {}

    return apiResponse(res, 200, true, {
      configured: true,
      model: GEMINI_MODEL,
      maskedKey: maskSecretKey(GEMINI_API_KEY)
    }, `Koneksi Gemini AI (${model}) berhasil diverifikasi dan disimpan aman di server!`);
  } catch (err) {
    return apiResponse(res, 500, false, null, err.message);
  }
});

app.post('/api/settings/gemini/test', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return apiResponse(res, 400, false, null, 'Gemini API Key belum dikonfigurasi di server.');
    }
    GEMINI_MODEL = normalizeGeminiModel(GEMINI_MODEL);
    await callGeminiInteractions(GEMINI_API_KEY, GEMINI_MODEL, 'Balas hanya satu kata: READY', '', false);
    return apiResponse(res, 200, true, { model: GEMINI_MODEL }, 'Koneksi Gemini AI berhasil terhubung!');
  } catch (err) {
    return apiResponse(res, 500, false, null, err.message);
  }
});

app.post('/api/ai/analyze-material', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return apiResponse(res, 400, false, null, 'Gemini API Key belum dikonfigurasi. Atur di menu Pengaturan.');
    }

    const material = req.body?.material || req.body;
    if (!material) return apiResponse(res, 400, false, null, 'Data material wajib dikirim.');

    const { systemInstruction, userPrompt } = buildMaterialPrompt(material);
    const result = await callGeminiInteractions(GEMINI_API_KEY, GEMINI_MODEL, userPrompt, systemInstruction, true);
    return apiResponse(res, 200, true, result, 'Analisis AI Gemini berhasil.');
  } catch (err) {
    return apiResponse(res, 500, false, null, err.message);
  }
});

app.post('/api/ai/analyze-batch', async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return apiResponse(res, 400, false, null, 'Gemini API Key belum dikonfigurasi.');
    }
    const items = req.body?.materials || [];
    if (!Array.isArray(items) || !items.length) {
      return apiResponse(res, 400, false, null, 'Daftar material wajib berupa array.');
    }

    const maxBatch = 10;
    const slice = items.slice(0, maxBatch);
    const results = [];
    for (const item of slice) {
      try {
        const { systemInstruction, userPrompt } = buildMaterialPrompt(item);
        const itemAnalysis = await callGeminiInteractions(GEMINI_API_KEY, GEMINI_MODEL, userPrompt, systemInstruction, true);
        results.push({ material_id: item.material_code || item.id, analysis: itemAnalysis, error: null });
      } catch (e) {
        results.push({ material_id: item.material_code || item.id, analysis: null, error: e.message });
      }
    }

    return apiResponse(res, 200, true, { results, count: results.length }, 'Batch analisis Gemini selesai.');
  } catch (err) {
    return apiResponse(res, 500, false, null, err.message);
  }
});

// =============================================================================
// ROUTES: DASHBOARD & MATERIALS
// =============================================================================

app.get('/api/materials/dashboard-summary', async (req, res) => {
  try {
    // Coba baca dari view vw_dashboard_summary
    let summary = null;
    try {
      const rows = await supabaseFetch('vw_dashboard_summary?limit=1');
      if (rows && rows.length) summary = rows[0];
    } catch (_) {}

    // Hitung manual jika view belum dibuat
    if (!summary) {
      const [allMat, allDup, allSim] = await Promise.all([
        supabaseFetch('material_raw?select=id,status,stock_qty,stock_value,material_group'),
        supabaseFetch('duplicate_analysis?select=potential_saving,review_status'),
        supabaseFetch('similar_material?select=saving_opportunity')
      ]);

      const totalMat = allMat?.length || 0;
      const dupCount = allDup?.length || 0;
      const simCount = allSim?.length || 0;
      const pendingReview = allDup?.filter(x => x.review_status === 'PENDING').length || 0;
      const totalSavings = (allDup || []).reduce((acc, x) => acc + (Number(x.potential_saving) || 0), 0) +
                           (allSim || []).reduce((acc, x) => acc + (Number(x.saving_opportunity) || 0), 0);

      // Distribusi grup material
      const groupMap = {};
      (allMat || []).forEach(m => {
        const g = m.material_group || 'OTHER';
        groupMap[g] = (groupMap[g] || 0) + 1;
      });
      const groupDistribution = Object.keys(groupMap).map(k => ({ group: k, count: groupMap[k] }));

      summary = {
        total_materials: totalMat,
        duplicated_count: dupCount,
        similar_count: simCount,
        potential_savings: totalSavings,
        data_quality_score: totalMat > 0 ? Math.max(50, Math.min(100, Math.round(100 - (dupCount / totalMat * 100)))) : 98,
        pending_review_count: pendingReview,
        group_distribution: groupDistribution
      };
    }

    return apiResponse(res, 200, true, summary, 'Dashboard summary berhasil dimuat.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

app.get('/api/materials', async (req, res) => {
  try {
    const page = parseInt(req.query.page || '1', 10);
    const limit = parseInt(req.query.limit || '25', 10);
    const search = cleanText(req.query.search);
    const offset = (page - 1) * limit;

    let query = `material_raw?order=created_at.desc&limit=${limit}&offset=${offset}`;
    if (search) {
      const sc = encodeURIComponent(`%${search}%`);
      query += `&or=(material_code.ilike.${sc},material_description.ilike.${sc},manufacturer.ilike.${sc},part_number.ilike.${sc})`;
    }

    const rows = await supabaseFetch(query, {
      prefer: 'count=exact'
    });

    return apiResponse(res, 200, true, { rows: rows || [], page, pageSize: limit }, 'Daftar material berhasil dimuat.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

// =============================================================================
// ROUTES: UPLOAD & EXCEL PROCESSING
// =============================================================================

app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    let rows = [];
    let fileName = 'Upload_Batch_' + new Date().toISOString().slice(0, 10);

    if (req.file) {
      fileName = req.file.originalname;
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const firstSheet = wb.Sheets[wb.SheetNames[0]];
      rows = XLSX.utils.sheet_to_json(firstSheet, { defval: '' });
    } else if (req.body.rows) {
      rows = req.body.rows;
      if (req.body.fileName) fileName = req.body.fileName;
    }

    if (!rows || !rows.length) {
      return apiResponse(res, 400, false, null, 'Tidak ada baris data material yang diunggah.');
    }

    // Normalisasi baris
    const cleanRows = rows.map((r, i) => {
      const code = cleanText(r.material_code || r.MATERIAL_CODE || r.Material_Code || r.Code || `MAT-${100000 + i}`);
      const desc = cleanText(r.material_description || r.MATERIAL_DESCRIPTION || r.Description || r.Deskripsi);
      const mfr = cleanText(r.manufacturer || r.MANUFACTURER || r.Merk || r.Brand || '-');
      const pn = cleanText(r.part_number || r.PART_NUMBER || r.Part_Number || '-');
      const normPn = cleanPartNumber(pn);
      const grp = cleanText(r.material_group || r.MATERIAL_GROUP || r.Group || 'GENERAL').toUpperCase();
      const uom = cleanText(r.base_uom || r.BASE_UOM || r.UOM || 'EA').toUpperCase();
      const qty = parseFloat(r.stock_qty || r.STOCK_QTY || r.Qty || 0) || 0;
      const val = parseFloat(r.stock_value || r.STOCK_VALUE || r.Value || 0) || 0;

      return {
        material_code: code,
        material_description: desc,
        manufacturer: mfr,
        part_number: pn,
        normalized_part_number: normPn,
        material_group: grp,
        base_uom: uom,
        stock_qty: qty,
        stock_value: val,
        status: 'ACTIVE_RAW',
        data_completeness: (code && desc && mfr !== '-' && pn !== '-') ? 100 : 75
      };
    });

    // Deduplikasi material_code terhadap database dan file internal (Append-only)
    const existingCodes = new Set();
    try {
      const existing = await supabaseFetch('material_raw?select=material_code&limit=50000');
      if (Array.isArray(existing)) {
        existing.forEach(item => {
          if (item.material_code) existingCodes.add(String(item.material_code).trim().toUpperCase());
        });
      }
    } catch (_) {}

    const seenInFile = new Set();
    const validRows = [];
    let skippedDuplicates = 0;

    cleanRows.forEach(row => {
      const upper = String(row.material_code).trim().toUpperCase();
      if (existingCodes.has(upper) || seenInFile.has(upper)) {
        skippedDuplicates++;
        return;
      }
      seenInFile.add(upper);
      validRows.push(row);
    });

    // Catat riwayat upload
    let uploadId = null;
    try {
      const hist = await supabaseFetch('upload_history', {
        method: 'POST',
        body: [{
          file_name: fileName,
          total_rows: rows.length,
          status: 'PROCESSING'
        }]
      });
      if (hist && hist[0]) uploadId = hist[0].id;
    } catch (_) {}

    // Batch insert ke material_raw (chunk per 500 rows)
    const CHUNK_SIZE = 500;
    for (let i = 0; i < validRows.length; i += CHUNK_SIZE) {
      const chunk = validRows.slice(i, i + CHUNK_SIZE);
      await supabaseFetch('material_raw', {
        method: 'POST',
        headers: {
          'Prefer': 'return=minimal'
        },
        body: chunk
      });
    }

    if (uploadId) {
      try {
        await supabaseFetch(`upload_history?id=eq.${uploadId}`, {
          method: 'PATCH',
          body: {
            status: 'COMPLETED',
            inserted_rows: validRows.length
          }
        });
      } catch (_) {}
    }

    return apiResponse(res, 200, true, {
      totalInserted: validRows.length,
      inserted: validRows.length,
      skipped: skippedDuplicates,
      errors: 0,
      totalRows: rows.length
    }, `Berhasil mengunggah ${validRows.length} material baru (${skippedDuplicates} duplikat dilewati).`);
  } catch (error) {
    return apiResponse(res, 500, false, null, 'Gagal upload: ' + error.message);
  }
});

app.get('/api/upload/history', async (req, res) => {
  try {
    const rows = await supabaseFetch('upload_history?order=created_at.desc&limit=10');
    return apiResponse(res, 200, true, rows || [], 'Riwayat upload dimuat.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

// =============================================================================
// ROUTES: AI CLEANSING & DUPLICATE REVIEW
// =============================================================================

app.post('/api/duplicates/run-ai', async (req, res) => {
  try {
    const { minDup = 75, minSim = 60, limit = 1000 } = req.body || {};
    const result = await supabaseFetch('rpc/run_material_cleansing_ai', {
      method: 'POST',
      body: {
        p_min_duplicate_score: Number(minDup) || 75,
        p_min_similarity_score: Number(minSim) || 60,
        p_limit: limit !== undefined && limit !== null ? Number(limit) : 1000
      }
    });

    return apiResponse(res, 200, true, result, 'Analisis AI Duplicate & Similarity selesai.');
  } catch (error) {
    return apiResponse(res, 500, false, null, 'Gagal menjalankan analisis AI: ' + error.message);
  }
});

app.get('/api/duplicates', async (req, res) => {
  try {
    const status = req.query.status || 'ALL';
    const minScore = parseFloat(req.query.minScore || '0') || 0;

    let query = 'duplicate_analysis?order=duplicate_score.desc&limit=250';
    if (status !== 'ALL') {
      query += `&review_status=eq.${encodeURIComponent(status)}`;
    }
    if (minScore > 0) {
      query += `&duplicate_score=gte.${minScore}`;
    }

    const rows = await supabaseFetch(query);
    return apiResponse(res, 200, true, rows || [], 'Data duplikat berhasil dimuat.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

app.post('/api/duplicates/decision', async (req, res) => {
  try {
    const { candidateId, decision, selectedMaster, notes, reviewerName } = req.body;
    if (!candidateId) return apiResponse(res, 400, false, null, 'Candidate ID wajib diisi.');

    const reviewer = req.actor.full_name || req.actor.username;
    const reviewedAt = new Date().toISOString();
    const encodedId = encodeURIComponent(candidateId);

    // 1. Update duplicate_analysis (fallback ke match_factors JSONB bila kolom review belum ada)
    try {
      await supabaseFetch(`duplicate_analysis?candidate_id=eq.${encodedId}`, {
        method: 'PATCH',
        body: {
          review_status: decision,
          recommended_master_code: selectedMaster || null,
          assigned_reviewer: reviewer,
          review_notes: notes || null,
          reviewed_at: reviewedAt
        }
      });
    } catch (patchErr) {
      if (!/PGRST204|Could not find|does not exist/i.test(String(patchErr.message || patchErr))) {
        throw patchErr;
      }
      let existingFactors = {};
      try {
        const cur = await supabaseFetch(`duplicate_analysis?candidate_id=eq.${encodedId}&select=match_factors&limit=1`);
        if (cur && cur[0] && cur[0].match_factors && typeof cur[0].match_factors === 'object') {
          existingFactors = cur[0].match_factors;
        }
      } catch (_) {}

      await supabaseFetch(`duplicate_analysis?candidate_id=eq.${encodedId}`, {
        method: 'PATCH',
        body: {
          review_status: decision,
          recommended_master_code: selectedMaster || null,
          match_factors: {
            ...existingFactors,
            assigned_reviewer: reviewer,
            review_notes: notes || null,
            reviewed_at: reviewedAt
          }
        }
      });
    }

    // 2. Jika MERGE_AND_OBSOLETE, perbarui master material (best-effort)
    if (decision === 'MERGE_AND_OBSOLETE' && selectedMaster) {
      try {
        await supabaseFetch(`material_raw?material_code=eq.${encodeURIComponent(selectedMaster)}`, {
          method: 'PATCH',
          body: { status: 'ACTIVE_GOLDEN' }
        });
      } catch (_) {}
    }

    return apiResponse(res, 200, true, null, 'Keputusan review berhasil disimpan.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

// =============================================================================
// ROUTES: LAPORAN EFISIENSI & APPROVED DUPLICATES
// =============================================================================

app.get('/api/reports/approved-duplicates', async (req, res) => {
  try {
    const status = req.query.status || 'APPROVED_DUPLICATE';
    let query = 'duplicate_analysis?order=potential_saving.desc,duplicate_score.desc&limit=500';

    if (status === 'ALL_APPROVED') {
      query += '&review_status=in.(APPROVED_DUPLICATE,MERGE_AND_OBSOLETE)';
    } else if (status) {
      query += `&review_status=eq.${encodeURIComponent(status)}`;
    }

    const rows = await supabaseFetch(query) || [];

    // Hitung ringkasan efisiensi
    let totalSavings = 0;
    let totalStockVal = 0;
    let scoreSum = 0;
    const clusters = new Set();

    rows.forEach(r => {
      const mf = (r.match_factors && typeof r.match_factors === 'object') ? r.match_factors : {};
      if (!r.assigned_reviewer && mf.assigned_reviewer) r.assigned_reviewer = mf.assigned_reviewer;
      if (!r.review_notes && mf.review_notes) r.review_notes = mf.review_notes;
      if (!r.reviewed_at && mf.reviewed_at) r.reviewed_at = mf.reviewed_at;

      totalSavings += Number(r.potential_saving) || 0;
      totalStockVal += (Number(r.val_a) || 0) + (Number(r.val_b) || 0);
      scoreSum += Number(r.duplicate_score) || 0;
      if (r.cluster_id) clusters.add(r.cluster_id);
    });

    const summary = {
      totalApproved: rows.length,
      totalPotentialSavings: totalSavings,
      totalStockValue: totalStockVal,
      avgDuplicateScore: rows.length ? parseFloat((scoreSum / rows.length).toFixed(1)) : 0,
      clustersCount: clusters.size
    };

    return apiResponse(res, 200, true, {
      summary,
      items: rows
    }, 'Laporan efisiensi approved duplicate berhasil dimuat.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

app.get('/api/similarity', async (req, res) => {
  try {
    const limit = parseInt(req.query.limit || '200', 10);
    const rows = await supabaseFetch(`similar_material?order=similarity_score.desc&limit=${limit}`);
    return apiResponse(res, 200, true, rows || [], 'Data similarity berhasil dimuat.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

// =============================================================================
// ROUTES: AUTH & RBAC (USER MANAGEMENT)
// =============================================================================

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return apiResponse(res, 400, false, null, 'Username dan password wajib diisi.');
    }

    const uName = cleanText(username).toLowerCase();
    const pHash = hashPassword(password);

    // Cari user di app_users
    const users = await supabaseFetch(`app_users?username=eq.${encodeURIComponent(uName)}&is_active=eq.true&limit=1`);
    if (!users || !users.length) {
      return apiResponse(res, 401, false, null, 'Username atau password salah.');
    }

    const user = users[0];
    if (user.password_hash !== pHash) {
      return apiResponse(res, 401, false, null, 'Username atau password salah.');
    }

    // Ambil permissions untuk role
    let permissions = null;
    try {
      const perms = await supabaseFetch(`app_role_permissions?role=eq.${encodeURIComponent(user.role)}&limit=1`);
      if (perms && perms[0]) {
        permissions = perms[0];
        if (typeof permissions.allowed_menus === 'string') {
          permissions.allowed_menus = JSON.parse(permissions.allowed_menus);
        }
      }
    } catch (_) {}

    const token = crypto.randomBytes(32).toString('hex');
    for (const [key, session] of sessions) if (session.expiresAt <= Date.now()) sessions.delete(key);
    sessions.set(token, { id: user.id, expiresAt: Date.now() + 21600000 });
    const userData = {
      id: user.id,
      username: user.username,
      full_name: user.full_name,
      role: user.role,
      permissions: AccessPolicy.normalize(user.role, permissions || {}),
      token
    };

    return apiResponse(res, 200, true, userData, 'Login berhasil.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

app.get('/api/auth/access-control', async (req, res) => {
  try {
    let allRoles = [];
    try {
      allRoles = await supabaseFetch('app_role_permissions?select=*') || [];
      allRoles.forEach(r => {
        if (typeof r.allowed_menus === 'string') {
          try { r.allowed_menus = JSON.parse(r.allowed_menus); } catch (_) {}
        }
      });
    } catch (_) {}

    const guestRole = allRoles.find(r => r.role === 'GUEST') || {
      role: 'GUEST',
      allowed_menus: ['dashboard', 'materials', 'similarity'],
      can_upload: false,
      can_run_ai: false,
      can_merge: false,
      can_manage_settings: false
    };

    return apiResponse(res, 200, true, {
      allRoles,
      guestPermissions: guestRole
    }, 'Access control dimuat.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

app.get('/api/users', async (req, res) => {
  try {
    const [users, roles] = await Promise.all([
      supabaseFetch('app_users?select=id,username,full_name,role,is_active,created_at&order=created_at.asc'),
      supabaseFetch('app_role_permissions?select=*')
    ]);

    (roles || []).forEach(r => {
      if (typeof r.allowed_menus === 'string') {
        try { r.allowed_menus = JSON.parse(r.allowed_menus); } catch (_) {}
      }
    });

    return apiResponse(res, 200, true, {
      users: users || [],
      roles: roles || []
    }, 'Data manajemen pengguna dimuat.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

app.post('/api/users/permissions', async (req, res) => {
  try {
    const { roleKey, allowedMenus } = req.body;
    if (!['GUEST', 'OPERATOR'].includes(roleKey)) return apiResponse(res, 400, false, null, 'Role ini tidak dapat diubah.');
    const permissionsObj = AccessPolicy.normalize(roleKey, { ...req.body.permissionsObj, allowed_menus: allowedMenus });
    if (!roleKey) return apiResponse(res, 400, false, null, 'Role key wajib diisi.');

    const payload = {
      role: roleKey,
      allowed_menus: permissionsObj.allowed_menus,
      can_upload: Boolean(permissionsObj?.can_upload),
      can_run_ai: Boolean(permissionsObj?.can_run_ai),
      can_merge: Boolean(permissionsObj?.can_merge),
      can_review: Boolean(permissionsObj?.can_review),
      can_run_consistency: Boolean(permissionsObj?.can_run_consistency),
      can_export_consistency: Boolean(permissionsObj?.can_export_consistency),
      can_manage_settings: Boolean(permissionsObj?.can_manage_settings),
      updated_at: new Date().toISOString()
    };

    await supabaseFetch(`app_role_permissions?role=eq.${encodeURIComponent(roleKey)}`, {
      method: 'PATCH',
      body: payload
    });

    return apiResponse(res, 200, true, payload, `Hak akses peran ${roleKey} berhasil disimpan.`);
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

app.post('/api/users', async (req, res) => {
  try {
    const userData = req.body.userData || req.body;
    if (!userData || !userData.username) {
      return apiResponse(res, 400, false, null, 'Username wajib diisi.');
    }

    const uName = cleanText(userData.username).toLowerCase();
    const fullName = cleanText(userData.full_name) || uName;
    const role = userData.role || 'OPERATOR';
    const isActive = userData.is_active !== undefined ? Boolean(userData.is_active) : true;

    if (userData.id) {
      // Edit User
      const patchData = {
        full_name: fullName,
        role: role,
        is_active: isActive
      };
      if (userData.password) {
        patchData.password_hash = hashPassword(userData.password);
      }

      await supabaseFetch(`app_users?id=eq.${userData.id}`, {
        method: 'PATCH',
        body: patchData
      });

      return apiResponse(res, 200, true, { id: userData.id, username: uName }, `Pengguna ${uName} berhasil diperbarui.`);
    } else {
      // Create User Baru
      if (!userData.password) {
        return apiResponse(res, 400, false, null, 'Password wajib diisi untuk pengguna baru.');
      }

      const newPayload = [{
        username: uName,
        full_name: fullName,
        password_hash: hashPassword(userData.password),
        role: role,
        is_active: isActive
      }];

      const inserted = await supabaseFetch('app_users', {
        method: 'POST',
        body: newPayload
      });

      return apiResponse(res, 201, true, inserted ? inserted[0] : null, `Pengguna ${uName} berhasil ditambahkan.`);
    }
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

app.delete('/api/users/:id', async (req, res) => {
  try {
    const userId = req.params.id;
    const username = cleanText(req.query.username).toLowerCase();

    if (username === 'admin') {
      return apiResponse(res, 400, false, null, 'Akun Administrator utama tidak boleh dihapus.');
    }

    await supabaseFetch(`app_users?id=eq.${userId}`, {
      method: 'DELETE'
    });

    return apiResponse(res, 200, true, { id: userId }, 'Pengguna berhasil dihapus.');
  } catch (error) {
    return apiResponse(res, 500, false, null, error.message);
  }
});

// =============================================================================
// SERVE STATIC FRONTEND
// =============================================================================
const frontendDir = path.resolve(__dirname, '..');
['js', 'css', 'templates'].forEach(dir => app.use('/' + dir, express.static(path.join(frontendDir, dir))));

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.sendFile(path.join(frontendDir, 'index.html'));
});

// Start Server
app.listen(PORT, () => {
  console.log(`=======================================================`);
  console.log(`🚀 REST API Backend aktif di: http://localhost:${PORT}`);
  console.log(`📦 Supabase URL: ${SUPABASE_URL}`);
  console.log(`💻 Frontend siap diakses di: http://localhost:${PORT}`);
  console.log(`=======================================================`);
});
