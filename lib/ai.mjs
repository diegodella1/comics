/**
 * Multi-provider AI Comic Metadata Enrichment Engine (zero external deps, Node 22 native fetch).
 * Supports Vision-enabled LLMs (Gemini, OpenAI, Anthropic, OpenRouter, Groq, Ollama/OpenAI-compatible)
 * reading the comic's actual cover + filename + existing catalog taxonomy, plus an intelligent
 * keyless fallback (encyclopedic comic heuristics + Wikipedia API enrichment).
 */

import fsp from 'node:fs/promises';
import { parseFilenameMetadata } from './comics.mjs';

export const CANONICAL_TYPES = [
  'Superhéroes',
  'Manga',
  'Novela Gráfica',
  'Cómic Europeo',
  'Historieta Argentina',
  'Sci-Fi / Fantasía',
  'Terror',
  'Humor / Tiras',
  'Indie / Alternativo',
];

export const DEFAULT_MODELS = {
  gemini: 'gemini-3.8-flash',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-haiku-4-5-20251001',
  openrouter: 'google/gemini-2.5-flash',
  groq: 'meta-llama/llama-4-scout-17b-16e-instruct',
  openai_compatible: 'llama3.2-vision',
};

export const PROVIDER_MODEL_PRESETS = {
  gemini: [
    { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash (recomendado · Vision)' },
    { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite (rápido · Vision)' },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro (máxima precisión · Vision)' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (cuentas previas)' },
  ],
  openai: [
    { id: 'gpt-4o-mini', label: 'GPT-4o mini (recomendado · económico + Vision)' },
    { id: 'gpt-4.1-mini', label: 'GPT-4.1 mini (rápido · Vision)' },
    { id: 'gpt-4.1-nano', label: 'GPT-4.1 nano (ultra económico)' },
    { id: 'gpt-4o', label: 'GPT-4o (alta precisión · Vision)' },
  ],
  anthropic: [
    { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5 (rápido · Vision)' },
    { id: 'claude-sonnet-4-5-20250929', label: 'Claude Sonnet 4.5 (alta precisión · Vision)' },
  ],
  openrouter: [
    { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash (vía OpenRouter)' },
    { id: 'openai/gpt-4o-mini', label: 'GPT-4o mini (vía OpenRouter)' },
    { id: 'anthropic/claude-haiku-4.5', label: 'Claude Haiku 4.5 (vía OpenRouter)' },
  ],
  groq: [
    { id: 'meta-llama/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B Vision' },
    { id: 'meta-llama/llama-4-maverick-17b-128e-instruct', label: 'Llama 4 Maverick 17B Vision' },
  ],
  openai_compatible: [
    { id: 'llama3.2-vision', label: 'Ollama: llama3.2-vision' },
    { id: 'qwen2.5vl', label: 'Ollama: qwen2.5vl' },
    { id: 'gemma3', label: 'Ollama: gemma3' },
  ],
  local: [
    { id: 'heuristics+wikipedia', label: 'Local + Wikipedia (sin API key)' },
  ],
};

export function resolveAiConfig(db) {
  const dbProvider = db.getSetting('ai_provider', '').trim().toLowerCase();
  const dbKey = db.getSetting('ai_api_key', '').trim();
  const dbModel = db.getSetting('ai_model', '').trim();
  const dbBaseUrl = db.getSetting('ai_base_url', '').trim();

  if (dbProvider && dbProvider !== 'auto') {
    const envFallbackKey =
      dbProvider === 'gemini'
        ? process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || ''
        : dbProvider === 'openai'
          ? process.env.OPENAI_API_KEY || ''
          : dbProvider === 'anthropic'
            ? process.env.ANTHROPIC_API_KEY || ''
            : dbProvider === 'openrouter'
              ? process.env.OPENROUTER_API_KEY || ''
              : dbProvider === 'groq'
                ? process.env.GROQ_API_KEY || ''
                : process.env.AI_API_KEY || '';
    const apiKey = dbKey || envFallbackKey;
    const cleanModel = dbModel && dbModel !== 'heuristics+wikipedia' ? dbModel : '';
    return {
      provider: dbProvider,
      apiKey,
      model: cleanModel || DEFAULT_MODELS[dbProvider] || '',
      baseUrl: dbBaseUrl || process.env.AI_BASE_URL || '',
      hasKey: Boolean(apiKey || dbProvider === 'openai_compatible' || dbProvider === 'local'),
    };
  }

  // If user saved a key under 'auto', infer provider from key prefix
  if (dbKey) {
    const inferred = dbKey.startsWith('AIza')
      ? 'gemini'
      : dbKey.startsWith('sk-ant-')
        ? 'anthropic'
        : dbKey.startsWith('sk-or-')
          ? 'openrouter'
          : dbKey.startsWith('gsk_')
            ? 'groq'
            : 'openai';
    const cleanModel = dbModel && dbModel !== 'heuristics+wikipedia' ? dbModel : '';
    return {
      provider: inferred,
      apiKey: dbKey,
      model: cleanModel || DEFAULT_MODELS[inferred] || '',
      baseUrl: dbBaseUrl || '',
      hasKey: true,
    };
  }

  // Auto-detect from environment variables or DB key
  const envChecks = [
    ['gemini', process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY],
    ['openai', process.env.OPENAI_API_KEY],
    ['anthropic', process.env.ANTHROPIC_API_KEY],
    ['openrouter', process.env.OPENROUTER_API_KEY],
    ['groq', process.env.GROQ_API_KEY],
  ];
  for (const [provider, key] of envChecks) {
    if (key && key.trim()) {
      return {
        provider,
        apiKey: key.trim(),
        model: dbModel || DEFAULT_MODELS[provider],
        baseUrl: dbBaseUrl || '',
        hasKey: true,
      };
    }
  }

  return {
    provider: 'local',
    apiKey: '',
    model: 'heuristics+wikipedia',
    baseUrl: '',
    hasKey: false,
  };
}

function buildPrompt(comic, taxonomy = {}, mode = 'fill_empty') {
  const existingSeries = (taxonomy.series || []).slice(0, 35).map((s) => s.name);
  const existingHeroes = (taxonomy.heroes || []).slice(0, 35).map((h) => h.name);
  const isEnhance = mode === 'enhance';

  const mission = isEnhance
    ? `MODO MEJORAR Y ENRIQUECER (IMPORTANTE):
El cómic ya tiene algunos datos cargados, pero tu tarea es REVISARLOS, CORREGIRLOS, PULIRLOS Y ENRIQUECERLOS al máximo:
- Limpiá el "title" (sin nombres de archivo feos, sin guiones bajos ni tags de escaneo) y normalizá "series", "storyArc", "hero", "writer", "artist", "publisher" y "year" con precisión enciclopédica.
- SIEMPRE redactá una "summary" (sinopsis) completa, atrapante y bien escrita en español (3 a 4 oraciones): explicá de qué trata la historia o etapa, quiénes son los personajes principales, el tono/estilo y por qué destaca este arco/volumen (sin spoilers del final). Si ya había una sinopsis corta, genérica o en inglés, reescribila y mejorala en español.
- Completá y enriquecé "tags" con 5 a 8 etiquetas útiles en español (género, temática, tono, editorial/etapa).
- Si un dato existente ya es correcto y preciso, conservalo o mejorá su formato.`
    : `Analizá la portada adjunta (si está presente) y los datos del archivo para devolver metadatos limpios, precisos y bien ordenados en JSON válido.`;

  return `Sos un catalogador y editor experto en cómics, manga, novela gráfica e historieta mundial.
${mission}

DATOS ACTUALES DEL ARCHIVO:
- Nombre de archivo original: ${comic.originalFilename || ''}
- Título actual: ${comic.title || ''}
- Serie actual: ${comic.series || ''}
- Volumen actual: ${comic.volume || ''}
- Número actual: ${comic.issueNumber || ''}
- Tipo actual: ${comic.comicType || ''}
- Héroe actual: ${comic.hero || ''}
- Arco / Saga actual: ${comic.storyArc || ''}
- Editorial actual: ${comic.publisher || ''}
- Guionista actual: ${comic.writer || ''}
- Dibujante actual: ${comic.artist || ''}
- Año actual: ${comic.year || ''}
- Idioma actual: ${comic.language || ''}
- Tags actuales: ${(comic.tags || []).join(', ')}
- Sinopsis actual: ${comic.summary || '(vacía)'}
- Páginas: ${comic.pageCount || 0} (${comic.format || ''})

SERIES YA EXISTENTES EN ESTA BIBLIOTECA (si el cómic pertenece a alguna, reutilizá exactamente el mismo nombre para agrupar bien):
${existingSeries.length ? existingSeries.join(', ') : '(ninguna todavía)'}

HÉROES/PERSONAJES YA EXISTENTES EN ESTA BIBLIOTECA:
${existingHeroes.length ? existingHeroes.join(', ') : '(ninguno todavía)'}

REGLAS ESTRICTAS:
1. Respondé ÚNICAMENTE con un objeto JSON válido (sin markdown, sin texto extra).
2. "comicType" DEBE ser uno de estos valores exactos: ${CANONICAL_TYPES.join(' | ')}.
3. "hero" NUNCA debe quedar vacío: indicá siempre el héroe, equipo o protagonista principal (ej: "Batman", "Doom Patrol", "Justice League International", "DC Universe" para eventos corales como 52, "John Difool" para El Incal, "Tomie" / "Souichi Tsujii" / "Kirie Goshima" / "Antología Junji Ito" para manga/antologías).
4. "publisher" SIEMPRE con el nombre oficial y completo de la editorial (usá "DC Comics" en vez de "DC", "Marvel Comics", "Vertigo", "Image Comics", "Dark Horse Comics", "Asahi Sonorama", "Shogakukan", "Kodansha", "Les Humanoïdes Associés", etc.). Nunca lo dejes vacío si la obra es conocida.
5. "year" SIEMPRE como entero de 4 dígitos (año de publicación original de la obra o de la edición recopilatoria). Usá tu conocimiento enciclopédico para completarlo siempre.
6. "readingDirection" debe ser "rtl" para todo manga japonés; si no, "ltr".
7. "summary" debe estar SIEMPRE en español natural, 3 a 4 oraciones atrapantes y editoriales sobre la trama, personajes y tono, sin spoilers.
8. "language" en código ISO de 2 letras ("es", "en", "ja", "fr", etc.) según el idioma del cómic/portada.
9. "tags": array de 5 a 8 etiquetas cortas y útiles en español (minúsculas).
10. Nunca pongas basura de nombres de archivo (códigos aleatorios, "Volume", "(digital)", scanlators) en "title", "series" ni "storyArc". Para omnibuses o colecciones, poné el nombre limpio de la serie en "series", el número de tomo en "volume", y el subtítulo/edición en "storyArc".

ESQUEMA JSON EXACTO:
{
  "title": "",
  "series": "",
  "issueNumber": "",
  "volume": "",
  "comicType": "",
  "hero": "",
  "storyArc": "",
  "writer": "",
  "artist": "",
  "publisher": "",
  "year": 2006,
  "language": "en",
  "readingDirection": "ltr",
  "tags": ["etiqueta1", "etiqueta2", "etiqueta3"],
  "summary": ""
}`;
}

function extractJsonObject(text) {
  if (!text || typeof text !== 'string') throw new Error('La IA devolvió una respuesta vacía');
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip markdown fences or extract first {...} block
    const cleaned = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start !== -1 && end > start) {
        return JSON.parse(cleaned.slice(start, end + 1));
      }
      throw new Error('La IA no devolvió un JSON válido');
    }
  }
}

export function sanitizeSuggestion(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const str = (v, max = 180) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, max) : '');

  const out = {};
  const title = str(raw.title, 240);
  if (title) out.title = title;
  const series = str(raw.series, 180);
  if (series) out.series = series;
  const issueNumber = str(raw.issueNumber, 32);
  if (issueNumber) out.issueNumber = issueNumber;
  const volume = str(raw.volume, 32);
  if (volume) out.volume = volume;
  const comicType = str(raw.comicType, 80);
  if (comicType) out.comicType = comicType;
  const hero = str(raw.hero, 140);
  if (hero) out.hero = hero;
  const storyArc = str(raw.storyArc, 180);
  if (storyArc) out.storyArc = storyArc;
  const writer = str(raw.writer, 180);
  if (writer) out.writer = writer;
  const artist = str(raw.artist, 180);
  if (artist) out.artist = artist;
  const publisher = str(raw.publisher, 140);
  if (publisher) out.publisher = publisher;
  const language = str(raw.language, 16).toLowerCase();
  if (language) out.language = language;
  const summary = str(raw.summary, 4000);
  if (summary) out.summary = summary;

  if (raw.year !== undefined && raw.year !== null && raw.year !== '') {
    const y = Number(raw.year);
    if (Number.isInteger(y) && y >= 1900 && y <= 2099) out.year = y;
  }
  if (raw.readingDirection === 'rtl' || raw.readingDirection === 'ltr') {
    out.readingDirection = raw.readingDirection;
  }
  if (Array.isArray(raw.tags)) {
    const tags = [...new Set(raw.tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, 12);
    if (tags.length) out.tags = tags;
  } else if (typeof raw.tags === 'string' && raw.tags.trim()) {
    const tags = [...new Set(raw.tags.split(/[,;]/).map((t) => t.trim()).filter(Boolean))].slice(0, 12);
    if (tags.length) out.tags = tags;
  }
  return out;
}

async function readCoverBase64(coverPath) {
  if (!coverPath) return null;
  try {
    const buf = await fsp.readFile(coverPath);
    if (buf.length > 4 * 1024 * 1024) return null;
    const mime = coverPath.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
    return { mime, base64: buf.toString('base64') };
  } catch {
    return null;
  }
}

async function callGemini({ apiKey, model, prompt, cover, _retried = false }) {
  const mdl = String(model || DEFAULT_MODELS.gemini).replace(/^models\//, '').trim();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(mdl)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const parts = [{ text: prompt }];
  if (cover) {
    parts.push({ inline_data: { mime_type: cover.mime, data: cover.base64 } });
  }
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: 'application/json',
      },
    }),
    signal: AbortSignal.timeout(45000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const errMsg = data?.error?.message || `Error Gemini HTTP ${resp.status}`;
    // Auto-follow Google's recommended replacement model if a model is deprecated/unavailable
    if (!_retried) {
      const hint = errMsg.match(/use\s+models\/([a-zA-Z0-9._-]+)/i);
      if (hint && hint[1] && hint[1] !== mdl) {
        return callGemini({ apiKey, model: hint[1], prompt, cover, _retried: true });
      }
    }
    throw new Error(errMsg);
  }
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n') || '';
  return extractJsonObject(text);
}

export async function listProviderModels({ provider, apiKey, baseUrl }) {
  const presets = PROVIDER_MODEL_PRESETS[provider] || [];
  if (provider === 'local' || (!apiKey && provider !== 'openai_compatible')) {
    return { ok: true, source: 'presets', models: presets };
  }

  try {
    if (provider === 'gemini') {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=${encodeURIComponent(apiKey)}`,
        { signal: AbortSignal.timeout(12000) },
      );
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error?.message || `Error Gemini HTTP ${resp.status}`);
      const live = (data.models || [])
        .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map((m) => {
          const id = String(m.name || '').replace(/^models\//, '');
          return { id, label: m.displayName ? `${m.displayName} (${id})` : id };
        })
        .filter((m) => /gemini/i.test(m.id) && !/embedding|tts|imagen|veo/i.test(m.id))
        .sort((a, b) => {
          const score = (x) => (/flash/i.test(x.id) ? 0 : /pro/i.test(x.id) ? 1 : 2);
          return score(a) - score(b) || b.id.localeCompare(a.id);
        });
      return { ok: true, source: 'live', models: live.length ? live : presets };
    }

    if (provider === 'openai' || provider === 'openrouter' || provider === 'groq' || provider === 'openai_compatible') {
      const root =
        provider === 'openrouter'
          ? baseUrl || 'https://openrouter.ai/api/v1'
          : provider === 'groq'
            ? baseUrl || 'https://api.groq.com/openai/v1'
            : provider === 'openai_compatible'
              ? baseUrl || 'http://127.0.0.1:11434/v1'
              : baseUrl || 'https://api.openai.com/v1';
      const headers = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const resp = await fetch(`${root.replace(/\/$/, '')}/models`, {
        headers,
        signal: AbortSignal.timeout(12000),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error?.message || `Error HTTP ${resp.status}`);
      let live = (data.data || [])
        .map((m) => ({ id: String(m.id || ''), label: m.name ? `${m.name} (${m.id})` : String(m.id || '') }))
        .filter((m) => m.id);
      if (provider === 'openai') {
        live = live.filter((m) => /^(gpt-4|gpt-5|o[134])/i.test(m.id) && !/realtime|audio|transcribe|tts|search|image/i.test(m.id));
        live.sort((a, b) => a.id.localeCompare(b.id));
      } else {
        live = live.slice(0, 80);
      }
      return { ok: true, source: 'live', models: live.length ? live : presets };
    }
  } catch (err) {
    return { ok: false, source: 'presets', error: err.message, models: presets };
  }

  return { ok: true, source: 'presets', models: presets };
}

async function callOpenAiStyle({ apiKey, model, baseUrl, prompt, cover, extraHeaders = {} }) {
  const endpoint = `${(baseUrl || 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`;
  const userContent = [{ type: 'text', text: prompt }];
  if (cover) {
    userContent.push({
      type: 'image_url',
      image_url: { url: `data:${cover.mime};base64,${cover.base64}` },
    });
  }
  const headers = {
    'Content-Type': 'application/json',
    ...extraHeaders,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = {
    model,
    temperature: 0.2,
    messages: [{ role: 'user', content: userContent }],
    response_format: { type: 'json_object' },
  };

  let resp = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  });
  // Some OpenAI-compatible/local models reject response_format or vision -> graceful retry without response_format
  if (!resp.ok && resp.status === 400) {
    delete body.response_format;
    resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(45000),
    });
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data?.error?.message || `Error API IA HTTP ${resp.status}`);
  }
  const text = data?.choices?.[0]?.message?.content || '';
  return extractJsonObject(text);
}

async function callAnthropic({ apiKey, model, prompt, cover }) {
  const content = [];
  if (cover) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: cover.mime, data: cover.base64 },
    });
  }
  content.push({ type: 'text', text: prompt });

  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: model || DEFAULT_MODELS.anthropic,
      max_tokens: 1024,
      temperature: 0.2,
      messages: [{ role: 'user', content }],
    }),
    signal: AbortSignal.timeout(45000),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data?.error?.message || `Error Anthropic HTTP ${resp.status}`);
  }
  const text = (data?.content || []).map((b) => b.text || '').join('\n');
  return extractJsonObject(text);
}

// ---------- SMART KEYLESS ENRICHMENT (HEURISTICS + WIKIPEDIA) ----------

const KNOWN_COMIC_RULES = [
  { re: /\b(batman|detective comics|gotham|nightwing|robin|catwoman|joker)\b/i, hero: 'Batman', publisher: 'DC Comics', comicType: 'Superhéroes' },
  { re: /\b(superman|action comics|supergirl|krypton)\b/i, hero: 'Superman', publisher: 'DC Comics', comicType: 'Superhéroes' },
  { re: /\b(wonder woman)\b/i, hero: 'Wonder Woman', publisher: 'DC Comics', comicType: 'Superhéroes' },
  { re: /\b(justice league|jli|jla|liga de la justicia)\b/i, hero: 'Justice League', publisher: 'DC Comics', comicType: 'Superhéroes' },
  { re: /\b(animal man)\b/i, hero: 'Animal Man', series: 'Animal Man', publisher: 'DC Comics / Vertigo', comicType: 'Superhéroes' },
  { re: /\b(doom patrol)\b/i, hero: 'Doom Patrol', series: 'Doom Patrol', publisher: 'DC Comics / Vertigo', comicType: 'Superhéroes' },
  { re: /\b(flex mentallo)\b/i, hero: 'Flex Mentallo', series: 'Flex Mentallo', writer: 'Grant Morrison', artist: 'Frank Quitely', publisher: 'Vertigo', comicType: 'Superhéroes' },
  { re: /\b(52 omnibus|52\s*#)\b/i, hero: 'DC Universe', series: '52', writer: 'Geoff Johns, Grant Morrison, Greg Rucka, Mark Waid', publisher: 'DC Comics', comicType: 'Superhéroes', year: 2006 },
  { re: /\b(sandman|morpheus|dream)\b/i, hero: 'Sandman', series: 'The Sandman', writer: 'Neil Gaiman', publisher: 'Vertigo', comicType: 'Novela Gráfica' },
  { re: /\b(swamp thing|cosa del pantano)\b/i, hero: 'Swamp Thing', series: 'Swamp Thing', publisher: 'DC Comics / Vertigo', comicType: 'Terror' },
  { re: /\b(hellblazer|constantine)\b/i, hero: 'John Constantine', series: 'Hellblazer', publisher: 'Vertigo', comicType: 'Terror' },
  { re: /\b(watchmen)\b/i, hero: 'Watchmen', series: 'Watchmen', writer: 'Alan Moore', artist: 'Dave Gibbons', publisher: 'DC Comics', comicType: 'Novela Gráfica', year: 1986 },
  { re: /\b(spider[- ]?man|peter parker|miles morales)\b/i, hero: 'Spider-Man', publisher: 'Marvel Comics', comicType: 'Superhéroes' },
  { re: /\b(x[- ]?men|wolverine|uncanny x)\b/i, hero: 'X-Men', publisher: 'Marvel Comics', comicType: 'Superhéroes' },
  { re: /\b(avengers|vengadores)\b/i, hero: 'Avengers', publisher: 'Marvel Comics', comicType: 'Superhéroes' },
  { re: /\b(daredevil)\b/i, hero: 'Daredevil', publisher: 'Marvel Comics', comicType: 'Superhéroes' },
  { re: /\b(fantastic four|cuatro fant[aá]sticos)\b/i, hero: 'Fantastic Four', publisher: 'Marvel Comics', comicType: 'Superhéroes' },
  { re: /\b(invincible)\b/i, hero: 'Invincible', series: 'Invincible', writer: 'Robert Kirkman', publisher: 'Image Comics', comicType: 'Superhéroes' },
  { re: /\b(saga)\b/i, series: 'Saga', writer: 'Brian K. Vaughan', artist: 'Fiona Staples', publisher: 'Image Comics', comicType: 'Sci-Fi / Fantasía' },
  { re: /\b(hellboy)\b/i, hero: 'Hellboy', series: 'Hellboy', writer: 'Mike Mignola', artist: 'Mike Mignola', publisher: 'Dark Horse Comics', comicType: 'Terror' },
  { re: /\b(junji ito|uzumaki|tomie|gyo|museum of terror)\b/i, writer: 'Junji Ito', artist: 'Junji Ito', comicType: 'Manga', readingDirection: 'rtl', tags: ['manga', 'terror', 'horror japonés'] },
  { re: /\b(akira)\b/i, hero: 'Kaneda', series: 'Akira', writer: 'Katsuhiro Otomo', artist: 'Katsuhiro Otomo', publisher: 'Kodansha', comicType: 'Manga', readingDirection: 'rtl' },
  { re: /\b(berserk)\b/i, hero: 'Guts', series: 'Berserk', writer: 'Kentaro Miura', artist: 'Kentaro Miura', comicType: 'Manga', readingDirection: 'rtl' },
  { re: /\b(eternauta)\b/i, hero: 'Juan Salvo', series: 'El Eternauta', writer: 'Héctor Germán Oesterheld', artist: 'Francisco Solano López', publisher: 'Hora Cero', comicType: 'Historieta Argentina', language: 'es' },
  { re: /\b(mafalda)\b/i, hero: 'Mafalda', series: 'Mafalda', writer: 'Quino', artist: 'Quino', publisher: 'Ediciones de la Flor', comicType: 'Historieta Argentina', language: 'es' },
  { re: /\b(corto malt[eé]s|corto maltese)\b/i, hero: 'Corto Maltés', series: 'Corto Maltés', writer: 'Hugo Pratt', artist: 'Hugo Pratt', comicType: 'Cómic Europeo' },
  { re: /\b(incal|moebius|metabarones|metabarons)\b/i, writer: 'Alejandro Jodorowsky', artist: 'Moebius', comicType: 'Cómic Europeo' },
  { re: /\b(tint[ií]n)\b/i, hero: 'Tintín', series: 'Las Aventuras de Tintín', writer: 'Hergé', artist: 'Hergé', publisher: 'Casterman', comicType: 'Cómic Europeo' },
  { re: /\b(ast[eé]rix)\b/i, hero: 'Astérix', series: 'Astérix', writer: 'René Goscinny', artist: 'Albert Uderzo', publisher: 'Dargaud', comicType: 'Cómic Europeo' },
  { re: /\b(grant morrison)\b/i, writer: 'Grant Morrison' },
  { re: /\b(alan moore)\b/i, writer: 'Alan Moore' },
  { re: /\b(frank miller)\b/i, writer: 'Frank Miller' },
  { re: /\b(neil gaiman)\b/i, writer: 'Neil Gaiman' },
  { re: /\b(brian michael bendis)\b/i, writer: 'Brian Michael Bendis' },
  { re: /\b(geoff johns)\b/i, writer: 'Geoff Johns' },
  { re: /\b(jonathan hickman)\b/i, writer: 'Jonathan Hickman' },
  { re: /\b(garth ennis)\b/i, writer: 'Garth Ennis' },
  { re: /\b(ed brubaker)\b/i, writer: 'Ed Brubaker' },
  { re: /\b(keith giffen|j\.?m\.? dematteis)\b/i, writer: 'Keith Giffen, J.M. DeMatteis' },
];

async function queryWikipediaSummary(query) {
  const clean = String(query || '')
    .replace(/\b(omnibus|vol\.?\s*\d+|v\d+|book\s*\d+|tomo\s*\d+|#\d+|cbr|cbz)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length < 3) return null;

  for (const lang of ['es', 'en']) {
    try {
      const searchUrl = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(clean + ' comic')}&srlimit=2&format=json`;
      const sResp = await fetch(searchUrl, {
        headers: { 'User-Agent': 'ComicsArchive/1.0' },
        signal: AbortSignal.timeout(6000),
      });
      if (!sResp.ok) continue;
      const sData = await sResp.json();
      const first = sData?.query?.search?.[0];
      if (!first?.title) continue;

      const sumUrl = `https://${lang}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(first.title)}`;
      const sumResp = await fetch(sumUrl, {
        headers: { 'User-Agent': 'ComicsArchive/1.0' },
        signal: AbortSignal.timeout(6000),
      });
      if (!sumResp.ok) continue;
      const sumData = await sumResp.json();
      if (sumData?.extract && sumData.extract.length > 40) {
        return {
          title: sumData.title,
          extract: sumData.extract.split(/(?<=\.)\s+/).slice(0, 3).join(' ').slice(0, 600),
          lang,
        };
      }
    } catch {
      // offline or blocked
    }
  }
  return null;
}

async function runKeylessEnrichment(comic) {
  const parsed = parseFilenameMetadata(comic.originalFilename || comic.title || '');
  const haystack = `${comic.originalFilename || ''} ${comic.title || ''} ${comic.series || ''}`;
  const out = {
    title: parsed.title || comic.title,
    series: parsed.series || '',
    storyArc: parsed.storyArc || '',
    issueNumber: parsed.issueNumber || '',
    volume: parsed.volume || '',
    year: parsed.year || null,
    tags: [],
  };

  if (/\bby\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})\b/.test(haystack)) {
    const m = haystack.match(/\bby\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2})\b/);
    if (m) out.writer = m[1].trim();
  }
  if (/\b(omnibus)\b/i.test(haystack)) {
    out.tags.push('omnibus');
    if (!out.storyArc) out.storyArc = 'Omnibus';
  }
  if (/\b(book|libro|tomo)\s*0*(\d+)\b/i.test(haystack) && !out.volume) {
    const m = haystack.match(/\b(?:book|libro|tomo)\s*0*(\d+)\b/i);
    if (m) out.volume = m[1];
  }
  if (/\bJLI\b/.test(haystack)) {
    out.series = 'Justice League International';
    out.hero = 'Justice League International';
    out.publisher = 'DC Comics';
    out.comicType = 'Superhéroes';
  }

  for (const rule of KNOWN_COMIC_RULES) {
    if (!rule.re.test(haystack)) continue;
    for (const [k, v] of Object.entries(rule)) {
      if (k === 're') continue;
      if (k === 'tags') out.tags.push(...v);
      else if (!out[k]) out[k] = v;
    }
  }

  if (!out.language) {
    out.language = /\b(el |la |los |las |tomo|edici[oó]n|cap[ií]tulo|historieta|espa[nñ]ol)\b/i.test(haystack) ? 'es' : 'en';
  }
  if (!out.readingDirection) {
    out.readingDirection = out.comicType === 'Manga' ? 'rtl' : 'ltr';
  }

  const wiki = await queryWikipediaSummary(out.series || out.title || comic.title);
  if (wiki) {
    out.summary = wiki.extract;
    if (!out.year) {
      const ym = wiki.extract.match(/\b(19[3-9]\d|20[0-2]\d)\b/);
      if (ym) out.year = Number(ym[1]);
    }
  }

  if (out.comicType) out.tags.push(out.comicType.toLowerCase());
  if (out.publisher) out.tags.push(out.publisher.toLowerCase());
  out.tags = [...new Set(out.tags)].slice(0, 8);

  return sanitizeSuggestion(out);
}

export async function enrichComicWithAi(comic, { db, coverPath, taxonomy = {}, mode = 'fill_empty' }) {
  const cfg = resolveAiConfig(db);

  if (cfg.provider === 'local' || (!cfg.apiKey && cfg.provider !== 'openai_compatible')) {
    const suggestion = await runKeylessEnrichment(comic);
    return {
      provider: 'local',
      model: 'heuristics+wikipedia',
      usedVision: false,
      suggestion,
    };
  }

  const cover = await readCoverBase64(coverPath);
  const prompt = buildPrompt(comic, taxonomy, mode);
  let raw;

  if (cfg.provider === 'gemini') {
    raw = await callGemini({ apiKey: cfg.apiKey, model: cfg.model, prompt, cover });
  } else if (cfg.provider === 'anthropic') {
    raw = await callAnthropic({ apiKey: cfg.apiKey, model: cfg.model, prompt, cover });
  } else if (cfg.provider === 'openrouter') {
    raw = await callOpenAiStyle({
      apiKey: cfg.apiKey,
      model: cfg.model || DEFAULT_MODELS.openrouter,
      baseUrl: cfg.baseUrl || 'https://openrouter.ai/api/v1',
      prompt,
      cover,
      extraHeaders: { 'HTTP-Referer': 'https://comics.diegodella.ar', 'X-Title': 'COMICS Archivo' },
    });
  } else if (cfg.provider === 'groq') {
    raw = await callOpenAiStyle({
      apiKey: cfg.apiKey,
      model: cfg.model || DEFAULT_MODELS.groq,
      baseUrl: cfg.baseUrl || 'https://api.groq.com/openai/v1',
      prompt,
      cover,
    });
  } else if (cfg.provider === 'openai_compatible') {
    raw = await callOpenAiStyle({
      apiKey: cfg.apiKey,
      model: cfg.model || DEFAULT_MODELS.openai_compatible,
      baseUrl: cfg.baseUrl || 'http://127.0.0.1:11434/v1',
      prompt,
      cover,
    });
  } else {
    raw = await callOpenAiStyle({
      apiKey: cfg.apiKey,
      model: cfg.model || DEFAULT_MODELS.openai,
      baseUrl: cfg.baseUrl || 'https://api.openai.com/v1',
      prompt,
      cover,
    });
  }

  return {
    provider: cfg.provider,
    model: cfg.model,
    usedVision: Boolean(cover),
    suggestion: sanitizeSuggestion(raw),
  };
}

export function mergeComicMetadata(existing, suggestion, mode = 'fill_empty') {
  if (mode === 'overwrite') {
    return { ...suggestion };
  }
  const textFields = [
    'title',
    'series',
    'issueNumber',
    'volume',
    'comicType',
    'hero',
    'storyArc',
    'writer',
    'artist',
    'publisher',
    'language',
    'summary',
  ];

  if (mode === 'enhance') {
    // Non-destructive enhancement: applies every non-empty AI improvement (including richer summary & merged tags)
    // without ever wiping an existing field with empty data
    const patch = {};
    for (const field of textFields) {
      const cur = String(existing[field] || '').trim();
      const next = suggestion[field] !== undefined && suggestion[field] !== null ? String(suggestion[field]).trim() : '';
      if (next && next !== cur) {
        patch[field] = next;
      }
    }
    if (suggestion.year && suggestion.year !== existing.year) {
      patch.year = suggestion.year;
    }
    if (suggestion.tags?.length) {
      const existingTags = Array.isArray(existing.tags) ? existing.tags : [];
      const merged = [...new Set([...existingTags, ...suggestion.tags].map((t) => String(t).trim()).filter(Boolean))].slice(0, 14);
      const changed = merged.length !== existingTags.length || merged.some((t, i) => t !== existingTags[i]);
      if (changed) patch.tags = merged;
    }
    if (suggestion.readingDirection && suggestion.readingDirection !== existing.readingDirection) {
      patch.readingDirection = suggestion.readingDirection;
    }
    return patch;
  }

  const patch = {};
  for (const field of textFields) {
    const cur = String(existing[field] || '').trim();
    const next = suggestion[field];
    if (!cur && next) patch[field] = next;
  }
  if (!existing.year && suggestion.year) patch.year = suggestion.year;
  if ((!existing.tags || !existing.tags.length) && suggestion.tags?.length) {
    patch.tags = suggestion.tags;
  }
  if (suggestion.readingDirection === 'rtl' && existing.readingDirection !== 'rtl') {
    patch.readingDirection = 'rtl';
  }
  return patch;
}

export async function testAiProvider(cfg) {
  const fakeComic = {
    title: 'Batman Year One #1',
    originalFilename: 'Batman_Year_One_01_(1987).cbz',
    pageCount: 24,
    format: 'CBZ',
  };
  if (cfg.provider === 'local') {
    const s = await runKeylessEnrichment(fakeComic);
    return { ok: true, provider: 'local', model: 'heuristics+wikipedia', sampleTitle: s.title };
  }
  const prompt = buildPrompt(fakeComic, {});
  let raw;
  if (cfg.provider === 'gemini') {
    raw = await callGemini({ apiKey: cfg.apiKey, model: cfg.model, prompt, cover: null });
  } else if (cfg.provider === 'anthropic') {
    raw = await callAnthropic({ apiKey: cfg.apiKey, model: cfg.model, prompt, cover: null });
  } else if (cfg.provider === 'openrouter') {
    raw = await callOpenAiStyle({
      apiKey: cfg.apiKey,
      model: cfg.model || DEFAULT_MODELS.openrouter,
      baseUrl: cfg.baseUrl || 'https://openrouter.ai/api/v1',
      prompt,
      cover: null,
    });
  } else if (cfg.provider === 'groq') {
    raw = await callOpenAiStyle({
      apiKey: cfg.apiKey,
      model: cfg.model || DEFAULT_MODELS.groq,
      baseUrl: cfg.baseUrl || 'https://api.groq.com/openai/v1',
      prompt,
      cover: null,
    });
  } else if (cfg.provider === 'openai_compatible') {
    raw = await callOpenAiStyle({
      apiKey: cfg.apiKey,
      model: cfg.model || DEFAULT_MODELS.openai_compatible,
      baseUrl: cfg.baseUrl || 'http://127.0.0.1:11434/v1',
      prompt,
      cover: null,
    });
  } else {
    raw = await callOpenAiStyle({
      apiKey: cfg.apiKey,
      model: cfg.model || DEFAULT_MODELS.openai,
      baseUrl: cfg.baseUrl || 'https://api.openai.com/v1',
      prompt,
      cover: null,
    });
  }
  const clean = sanitizeSuggestion(raw);
  return { ok: true, provider: cfg.provider, model: cfg.model, sampleTitle: clean.title || 'OK' };
}
