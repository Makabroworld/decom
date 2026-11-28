import { KEYS, MODIFIERS, SYSTEM_ACTIONS, type AppEntry, type Modifier, type SystemAction } from '../shared/protocol';
import { modVks, type InputDriver } from './input';
import type { HostDisplay } from './agent';

/**
 * DeCom's realtime voice assistant. Runs on the PC (API keys never leave it):
 *   Gemini multimodal agent (native audio + live screenshots + computer-use tools)
 *   + ElevenLabs ultra-low-latency TTS for back-and-forth spoken conversation.
 *   Also supports OpenAI-compatible endpoints as a fallback.
 */

export interface AiConfig {
  geminiKey?: string;
  geminiModel?: string;
  geminiVoice?: string;
  geminiBaseUrl?: string;
  openaiKey: string;
  baseUrl: string;
  chatModel: string;
  sttModel: string;
  ttsModel: string;
  ttsVoice: string;
  elevenKey: string;
  elevenVoice: string;
  elevenModel?: string;
}

export const GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-3.8-flash',
  'gemini-2.5-flash',
];

const GEMINI_FALLBACK_ORDER = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.8-flash'];
const GEMINI_TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-2.5-flash-preview-tts', 'gemini-3.1-flash-tts-preview'];

export const GEMINI_VOICES: { id: string; name: string }[] = [
  { id: 'Aoede', name: 'Aoede (Warm, natural)' },
  { id: 'Puck', name: 'Puck (Upbeat, friendly)' },
  { id: 'Kore', name: 'Kore (Calm, clear)' },
  { id: 'Zephyr', name: 'Zephyr (Bright, conversational)' },
  { id: 'Charon', name: 'Charon (Steady, deep)' },
  { id: 'Fenrir', name: 'Fenrir (Bold, energetic)' },
];

export const ELEVEN_PRESET_VOICES: { id: string; name: string }[] = [
  { id: '21m00Tcm4TlvDq8ikWAM', name: 'Rachel (Calm, clear)' },
  { id: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah (Warm, conversational)' },
  { id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George (Steady, natural)' },
  { id: 'IKne3meq5aSn9XLyUdCD', name: 'Charlie (Casual, upbeat)' },
  { id: 'ErXwobaYiN019PkySvjV', name: 'Antoni (Friendly, crisp)' },
  { id: 'TxGEqnHWrfWFTfGW9XjX', name: 'Josh (Deep, resonant)' },
  { id: 'Xb7hH8MSUJpSbSDYk0k2', name: 'Alice (Bright, articulate)' },
];

export const MODEL_PREFS = {
  chat: ['gpt-5.1', 'gpt-5', 'gpt-5-mini', 'gpt-4.1', 'gpt-4o'],
  stt: ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1'],
  tts: ['gpt-4o-mini-tts', 'tts-1'],
};

export type AgentEvent =
  | { op: 'state'; state: 'listening' | 'transcribing' | 'thinking' | 'acting' | 'speaking' | 'idle' }
  | { op: 'heard'; text: string }
  | { op: 'step'; text: string }
  | { op: 'say'; text: string; audio?: Uint8Array; mime?: string }
  | { op: 'reply'; text: string; audio?: Uint8Array; mime?: string }
  | { op: 'silent' }
  | { op: 'error'; msg: string };

export interface AssistantDeps {
  config: () => AiConfig;
  input: InputDriver;
  displays: () => Promise<HostDisplay[]>;
  snapshot?: (displayId: string, maxWidth: number) => Promise<Uint8Array | null>;
  absFor: (displayId: string, x: number, y: number) => Promise<{ nx: number; ny: number } | null>;
  listApps: () => Promise<AppEntry[]>;
  launch: (app: AppEntry) => void;
  openUrl: (url: string) => boolean;
  log: (msg: string) => void;
  fetch?: typeof fetch;
}

interface ToolSpec {
  name: string;
  description: string;
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
}

const SAY_PROP = {
  type: 'string',
  description:
    'Optional brief spoken status (3-7 words, natural speech) to say aloud to the user right as this action starts, e.g. "Opening Spotify now." Only set on the first step of a multi-step action so you do not over-talk.',
};

const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'open_app',
    description: 'Open an installed Windows app by name (preferred over clicking icons).',
    properties: { name: { type: 'string', description: 'App name, e.g. Spotify, Chrome, Notepad, VS Code, Calculator' }, say: SAY_PROP },
    required: ['name'],
  },
  {
    name: 'open_url',
    description:
      'Open an http(s) URL in the default browser. Tip: for searches or sites, open the direct URL (e.g. https://www.youtube.com/results?search_query=lofi+beats or https://www.google.com/search?q=...) instead of manually typing into the address bar.',
    properties: { url: { type: 'string' }, say: SAY_PROP },
    required: ['url'],
  },
  {
    name: 'click',
    description: 'Click at (x, y) pixel coordinates of the latest screenshot (origin is top-left 0,0).',
    properties: {
      x: { type: 'number', description: 'Horizontal pixel coordinate in the latest screenshot' },
      y: { type: 'number', description: 'Vertical pixel coordinate in the latest screenshot' },
      button: { type: 'string', enum: ['left', 'right', 'middle'] },
      double: { type: 'boolean', description: 'True to double-click' },
      say: SAY_PROP,
    },
    required: ['x', 'y'],
  },
  {
    name: 'move_mouse',
    description: 'Move/hover the mouse cursor to (x, y) pixel coordinates of the latest screenshot without clicking.',
    properties: { x: { type: 'number' }, y: { type: 'number' } },
    required: ['x', 'y'],
  },
  {
    name: 'drag',
    description: 'Press and drag from (fromX, fromY) to (toX, toY) in screenshot pixel coordinates.',
    properties: {
      fromX: { type: 'number' },
      fromY: { type: 'number' },
      toX: { type: 'number' },
      toY: { type: 'number' },
      say: SAY_PROP,
    },
    required: ['fromX', 'fromY', 'toX', 'toY'],
  },
  {
    name: 'type_text',
    description: 'Type text at the current keyboard focus. Set clearFirst=true to replace existing field text, or pressEnter=true to submit.',
    properties: {
      text: { type: 'string' },
      clearFirst: { type: 'boolean', description: 'Select all and clear before typing' },
      pressEnter: { type: 'boolean', description: 'Press Enter after typing' },
      say: SAY_PROP,
    },
    required: ['text'],
  },
  {
    name: 'press_keys',
    description:
      'Press a key or keyboard shortcut, e.g. ["ctrl","s"], ["ctrl","l"], ["alt","tab"], ["win","d"], ["enter"], ["space"], ["esc"]. Allowed keys: letters a-z, digits 0-9, enter, esc, tab, backspace, delete, space, up, down, left, right, home, end, pageup, pagedown, f1-f12, ctrl, shift, alt, win.',
    properties: { keys: { type: 'array', items: { type: 'string' } }, say: SAY_PROP },
    required: ['keys'],
  },
  {
    name: 'scroll',
    description: 'Scroll up, down, left, or right. Optionally pass (x, y) to position the cursor over a scrollable area first.',
    properties: {
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
      amount: { type: 'number', description: 'Wheel ticks 1-15 (default 5)' },
      x: { type: 'number' },
      y: { type: 'number' },
      say: SAY_PROP,
    },
    required: ['direction'],
  },
  {
    name: 'media',
    description: 'Control system media playback and volume.',
    properties: {
      action: { type: 'string', enum: ['playpause', 'next', 'prev', 'volup', 'voldown', 'volmute'] },
      steps: { type: 'number', description: 'For volup/voldown, number of volume steps 1-25 (default 5)' },
      say: SAY_PROP,
    },
    required: ['action'],
  },
  {
    name: 'clipboard',
    description: 'Read or set the Windows PC clipboard text.',
    properties: {
      action: { type: 'string', enum: ['get', 'set'] },
      text: { type: 'string', description: 'Text to copy when action is "set"' },
    },
    required: ['action'],
  },
  {
    name: 'list_installed_apps',
    description: 'List installed Start Menu applications on this PC when unsure of an exact app name.',
    properties: {},
  },
  {
    name: 'system_power',
    description: 'Lock the workstation, turn off the display, or put the PC to sleep.',
    properties: { action: { type: 'string', enum: ['lock', 'displayoff', 'sleep'] }, say: SAY_PROP },
    required: ['action'],
  },
  {
    name: 'wait',
    description: 'Wait 0.3 to 8 seconds for an app or web page to finish loading.',
    properties: { seconds: { type: 'number' } },
    required: ['seconds'],
  },
  {
    name: 'ignore_noise',
    description: 'Call this ONLY if the audio clip contains silence, unintelligible background noise, or accidental mic noise rather than user speech.',
    properties: {},
  },
  {
    name: 'finish',
    description:
      'Complete this turn and speak to the user (1-2 natural spoken sentences, no markdown or bullet points). Also use this to answer questions, ask a clarifying question, or ask confirmation before sensitive actions.',
    properties: { reply: { type: 'string' } },
    required: ['reply'],
  },
];

const HEARD_PROP = {
  type: 'string',
  description: 'When the user spoke via audio, include a short verbatim transcript of what they said on your first tool call.',
};

const OPENAI_TOOLS = TOOL_SPECS.map((t) => ({
  type: 'function' as const,
  function: {
    name: t.name,
    description: t.description,
    parameters: { type: 'object', properties: t.properties, required: t.required ?? [] },
  },
}));

function toGeminiSchema(s: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof s.type === 'string') out.type = s.type.toUpperCase();
  if (typeof s.description === 'string') out.description = s.description;
  if (Array.isArray(s.enum)) out.enum = s.enum;
  if (s.items && typeof s.items === 'object') out.items = toGeminiSchema(s.items as Record<string, unknown>);
  if (s.properties && typeof s.properties === 'object') {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s.properties as Record<string, Record<string, unknown>>)) props[k] = toGeminiSchema(v);
    out.properties = props;
  }
  if (Array.isArray(s.required) && s.required.length) out.required = s.required;
  return out;
}

const GEMINI_TOOLS = [
  {
    functionDeclarations: TOOL_SPECS.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: toGeminiSchema({
        type: 'object',
        properties: t.name === 'ignore_noise' ? t.properties : { ...t.properties, heard: HEARD_PROP },
        required: t.required ?? [],
      }),
    })),
  },
];

type ChatMessage =
  | { role: 'system' | 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'user'; content: string | ContentPart[] }
  | { role: 'tool'; tool_call_id: string; content: string };
type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string; detail?: string } };
interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown>; id?: string };
  thought?: boolean;
  thoughtSignature?: string;
  [k: string]: unknown;
}
interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

const SYSTEM = (pc: string, screen: string) => `You are DeCom, a fast, warm, realtime voice assistant operating the user's Windows computer "${pc}" while chatting back and forth with them on their phone.
- Act immediately and decisively using your tools. Prefer open_app, open_url (including direct search URLs like YouTube/Google queries), and keyboard shortcuts over slow manual clicking when faster, and use click/type_text/scroll whenever interacting with visible UI on the latest screenshot (${screen}).
- Screenshot pixel coordinates start at (0, 0) in the top-left corner up to the screenshot's width and height. Aim precisely at the center of buttons, links, or text fields you can see.
- After taking UI actions, inspect the updated screenshot to verify it worked before calling finish. For multi-step actions that take more than a second, you may include a short natural "say" phrase on your first tool call (e.g. "Opening Spotify now.") so the user hears instant feedback while you work.
- Before irreversible or sensitive actions (deleting files, sending messages/emails, making purchases, entering passwords, shutting down), stop and ask the user for confirmation via finish.
- If the user is just chatting, asking what's on their screen, or asking a follow-up question, answer conversationally with finish.
- If an audio input is pure background noise, silence, or an accidental tap with no speech, call ignore_noise.
- Keep spoken replies concise, natural, and conversational (1 to 2 short sentences). Never use markdown, bullet points, asterisks, or read raw URLs aloud.`;

/** Build the Gemini Developer API endpoint (primary) or Vertex AI Express endpoint (fallback for Vertex-only AQ.* keys). */
export function geminiEndpoint(apiKey: string, model: string, method = 'generateContent', customBase = '', vertexFallback = false): string {
  const m = encodeURIComponent(model || 'gemini-2.5-flash');
  if (customBase) {
    const b = customBase.replace(/\/$/, '');
    return `${b}/models/${m}:${method}`;
  }
  if (vertexFallback && !apiKey.startsWith('AIza')) {
    return `https://aiplatform.googleapis.com/v1beta1/publishers/google/models/${m}:${method}`;
  }
  return `https://generativelanguage.googleapis.com/v1beta/models/${m}:${method}`;
}

/** Width/height of a baseline or progressive JPEG. */
export function jpegSize(b: Uint8Array): { w: number; h: number } | null {
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    const len = (b[i + 2] << 8) | b[i + 3];
    if ((m >= 0xc0 && m <= 0xc3) || (m >= 0xc5 && m <= 0xc7) || (m >= 0xc9 && m <= 0xcb) || (m >= 0xcd && m <= 0xcf)) {
      return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
    }
    i += 2 + len;
  }
  return null;
}

export function pickModel(available: string[], prefs: string[], fallback: string) {
  return prefs.find((p) => available.includes(p)) ?? fallback;
}

const cleanAudioMime = (mime: string) => {
  const m = (mime || 'audio/webm').split(';')[0].trim().toLowerCase();
  if (m === 'audio/mp4' || m === 'audio/x-m4a') return 'audio/aac';
  return m || 'audio/webm';
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), rej(new Error('stopped'))), { once: true });
  });

export class Assistant {
  private history = new Map<string, { role: 'user' | 'assistant'; text: string }[]>();
  constructor(private deps: AssistantDeps) {}

  private get f() {
    return this.deps.fetch ?? fetch;
  }
  private cfg() {
    return this.deps.config();
  }
  get usingGemini() {
    return !!(this.cfg().geminiKey ?? '').trim();
  }
  get configured() {
    const c = this.cfg();
    return !!(c.geminiKey?.trim() || c.openaiKey?.trim());
  }

  // ---------------------------------------------------------------- Gemini REST

  private useVertexFallback = false;

  private async geminiCall(body: Record<string, unknown>, signal?: AbortSignal, modelOverride?: string | string[]): Promise<Record<string, unknown>> {
    const c = this.cfg();
    const key = (c.geminiKey ?? '').trim();
    if (!key) throw new Error('No Gemini API key. Add one in the DeCom window on the computer.');
    const candidates = Array.isArray(modelOverride)
      ? modelOverride
      : modelOverride
        ? [modelOverride]
        : [...new Set([c.geminiModel || 'gemini-3.5-flash-lite', ...GEMINI_FALLBACK_ORDER])];

    const sendOne = async (model: string, vertex: boolean) => {
      const base = geminiEndpoint(key, model, 'generateContent', c.geminiBaseUrl, vertex);
      const sep = base.includes('?') ? '&' : '?';
      return this.f(`${base}${sep}key=${encodeURIComponent(key)}`, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(body),
      });
    };

    let lastRes: Response | null = null;
    for (const model of candidates) {
      let res = await sendOne(model, this.useVertexFallback);
      if ((res.status === 401 || res.status === 403) && !c.geminiBaseUrl && !key.startsWith('AIza')) {
        const alt = await sendOne(model, !this.useVertexFallback);
        if (alt.ok) {
          this.useVertexFallback = !this.useVertexFallback;
          res = alt;
        }
      }
      if (res.ok) return (await res.json()) as Record<string, unknown>;
      lastRes = res;
      // Automatically fail over to the next flash-lite model on quota (429), busy (503), or deprecated model (404)
      if (res.status !== 429 && res.status !== 503 && res.status !== 404) break;
    }

    const res = lastRes!;
    let msg = `HTTP ${res.status}`;
    try {
      const j = (await res.json()) as { error?: { message?: string; status?: string } };
      msg = j?.error?.message ?? msg;
    } catch {
      /* ignore */
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`Gemini key rejected (${res.status}): ${msg}`);
    }
    throw new Error(`Gemini: ${msg}`);
  }

  async testGemini(): Promise<{ model: string }> {
    const model = this.cfg().geminiModel || 'gemini-3.5-flash-lite';
    await this.geminiCall({
      contents: [{ role: 'user', parts: [{ text: 'ok' }] }],
      generationConfig: { maxOutputTokens: 4 },
    });
    return { model };
  }

  async listElevenVoices(): Promise<{ id: string; name: string }[]> {
    const key = (this.cfg().elevenKey ?? '').trim();
    if (!key) return [];
    const r = await this.f('https://api.elevenlabs.io/v1/voices', {
      method: 'GET',
      headers: { 'xi-api-key': key },
    });
    if (!r.ok) throw new Error(`ElevenLabs key rejected (${r.status})`);
    const j = (await r.json()) as { voices?: { voice_id: string; name: string; category?: string }[] };
    return (j.voices ?? []).slice(0, 40).map((v) => ({ id: v.voice_id, name: v.name }));
  }

  // ---------------------------------------------------------------- OpenAI fallback REST

  private async api(path: string, init: RequestInit, signal?: AbortSignal) {
    const c = this.cfg();
    if (!c.openaiKey) throw new Error('No API key configured. Add your Gemini API key in the DeCom window on the computer.');
    const res = await this.f(`${c.baseUrl.replace(/\/$/, '')}${path}`, {
      ...init,
      signal,
      headers: { Authorization: `Bearer ${c.openaiKey}`, ...(init.headers ?? {}) },
    });
    if (!res.ok) {
      let msg = `${res.status}`;
      try {
        const j = await res.json();
        msg = j?.error?.message ?? msg;
      } catch {
        /* ignore */
      }
      throw new Error(`OpenAI: ${msg}`);
    }
    return res;
  }

  async listModels(): Promise<string[]> {
    const r = await this.api('/models', { method: 'GET' });
    const j = (await r.json()) as { data?: { id: string }[] };
    return (j.data ?? []).map((m) => m.id).sort();
  }

  // ---------------------------------------------------------------- Speech in / out

  async transcribe(audio: Uint8Array, mime: string, signal?: AbortSignal): Promise<string> {
    if (this.usingGemini) {
      const j = await this.geminiCall(
        {
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text: 'Transcribe the spoken words in this audio verbatim. Output ONLY the exact transcript text with no quotes or commentary. If there is no clear human speech, output nothing.',
                },
                { inlineData: { mimeType: cleanAudioMime(mime), data: Buffer.from(audio).toString('base64') } },
              ],
            },
          ],
          generationConfig: { temperature: 0, maxOutputTokens: 256, ...(this.fastThinkingConfig()) },
        },
        signal,
      );
      return extractGeminiText(j).trim();
    }
    const ext = mime.includes('mp4') || mime.includes('aac') ? 'm4a' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : 'webm';
    const form = new FormData();
    form.append('file', new Blob([audio as BlobPart], { type: mime || 'audio/webm' }), `speech.${ext}`);
    form.append('model', this.cfg().sttModel);
    const r = await this.api('/audio/transcriptions', { method: 'POST', body: form }, signal);
    const j = (await r.json()) as { text?: string };
    return (j.text ?? '').trim();
  }

  async speak(text: string, signal?: AbortSignal): Promise<{ audio: Uint8Array; mime: string } | null> {
    const c = this.cfg();
    const clean = text.trim();
    if (!clean) return null;
    if (c.elevenKey?.trim()) {
      const voiceId = encodeURIComponent(c.elevenVoice || '21m00Tcm4TlvDq8ikWAM');
      const modelId = c.elevenModel || 'eleven_flash_v2_5';
      for (const mid of [...new Set([modelId, 'eleven_turbo_v2_5'])]) {
        const r = await this.f(
          `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?optimize_streaming_latency=3&output_format=mp3_44100_64`,
          {
            method: 'POST',
            signal,
            headers: { 'xi-api-key': c.elevenKey.trim(), 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
            body: JSON.stringify({
              text: clean.slice(0, 1500),
              model_id: mid,
              voice_settings: { stability: 0.45, similarity_boost: 0.78, style: 0.15, use_speaker_boost: true },
            }),
          },
        );
        if (r.ok) return { audio: new Uint8Array(await r.arrayBuffer()), mime: 'audio/mpeg' };
        if (r.status === 401 || r.status === 403) {
          this.deps.log(`ElevenLabs voice rejected (${r.status}); falling back to Gemini voice`);
          break;
        }
      }
      this.deps.log('ElevenLabs voice failed; falling back to Gemini voice');
    }
    if (this.usingGemini) {
      const j = await this.geminiCall(
        {
          contents: [
            {
              role: 'user',
              parts: [{ text: clean.slice(0, 1200) }],
            },
          ],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: c.geminiVoice || 'Aoede' },
              },
            },
          },
        },
        signal,
        GEMINI_TTS_MODELS,
      );
      const parts = (j.candidates as { content?: { parts?: GeminiPart[] } }[] | undefined)?.[0]?.content?.parts ?? [];
      const audioPart = parts.find((p) => p.inlineData?.data);
      if (audioPart?.inlineData?.data) {
        const raw = new Uint8Array(Buffer.from(audioPart.inlineData.data, 'base64'));
        const mime = audioPart.inlineData.mimeType || 'audio/L16;rate=24000';
        if (mime.includes('wav') || mime.includes('mpeg') || mime.includes('mp3')) {
          return { audio: raw, mime };
        }
        const rateMatch = mime.match(/rate=(\d+)/i);
        const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
        return { audio: pcm16ToWav(raw, sampleRate), mime: 'audio/wav' };
      }
    }
    if (!c.openaiKey) return null;
    const r = await this.api(
      '/audio/speech',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: c.ttsModel, voice: c.ttsVoice || 'alloy', input: clean.slice(0, 1500), response_format: 'mp3' }),
      },
      signal,
    );
    return { audio: new Uint8Array(await r.arrayBuffer()), mime: 'audio/mpeg' };
  }

  private fastThinkingConfig() {
    const m = this.cfg().geminiModel || 'gemini-3.5-flash-lite';
    return /^gemini-2\.5-flash/.test(m) ? { thinkingConfig: { thinkingBudget: 0 } } : {};
  }

  private async screenshot(): Promise<{ jpg: Uint8Array; b64: string; part: ContentPart; w: number; h: number; displayId: string } | null> {
    if (!this.deps.snapshot) return null;
    const ds = await this.deps.displays();
    const d = ds.find((x) => x.primary) ?? ds[0];
    if (!d) return null;
    // 960px max width cuts image token cost roughly in half while keeping text and UI buttons crisp
    const jpg = await this.deps.snapshot(d.id, 960);
    if (!jpg) return null;
    const size = jpegSize(jpg) ?? { w: 960, h: Math.round((960 * d.height) / d.width) };
    const b64 = Buffer.from(jpg).toString('base64');
    return {
      jpg,
      b64,
      part: { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}`, detail: 'low' } },
      ...size,
      displayId: d.id,
    };
  }

  forget(sessionKey: string) {
    this.history.delete(sessionKey);
  }

  /**
   * Run a spoken audio turn in a single multimodal pass (no separate transcription call —
   * Gemini hears the audio, reports `heard` inside its tool call, and acts immediately, cutting API calls in half).
   */
  async runVoice(
    sessionKey: string,
    pcName: string,
    audio: Uint8Array,
    mime: string,
    emit: (e: AgentEvent) => void,
    signal: AbortSignal,
  ): Promise<{ reply: string; silent?: boolean }> {
    if (!this.usingGemini) {
      emit({ op: 'state', state: 'transcribing' });
      const text = await this.transcribe(audio, mime, signal);
      if (!text) return { reply: '', silent: true };
      emit({ op: 'heard', text });
      const reply = await this.run(sessionKey, pcName, text, emit, signal);
      return { reply };
    }
    return this.runGemini(sessionKey, pcName, { audio, mime }, emit, signal);
  }

  /** Run one text request to completion. Returns the final reply text. */
  async run(sessionKey: string, pcName: string, request: string, emit: (e: AgentEvent) => void, signal: AbortSignal): Promise<string> {
    if (this.usingGemini) {
      const r = await this.runGemini(sessionKey, pcName, { text: request }, emit, signal);
      return r.reply;
    }
    return this.runOpenAi(sessionKey, pcName, request, emit, signal);
  }

  // ---------------------------------------------------------------- Gemini multimodal agent loop

  private async runGemini(
    sessionKey: string,
    pcName: string,
    input: { text?: string; audio?: Uint8Array; mime?: string },
    emit: (e: AgentEvent) => void,
    signal: AbortSignal,
  ): Promise<{ reply: string; silent?: boolean }> {
    const past = this.history.get(sessionKey) ?? [];
    let shot = await this.screenshot();
    const screenDesc = shot ? `${shot.w}x${shot.h} pixels` : 'no screenshots are available, so rely on apps, links and keyboard';

    const userParts: GeminiPart[] = [];
    if (input.audio) {
      userParts.push({
        text: shot
          ? `Listen to the user's voice request, include what they said in "heard" on your first tool call, and act on their computer. Screen (${shot.w}x${shot.h}):`
          : `Listen to the user's voice request, include what they said in "heard" on your first tool call, and act on their computer.`,
      });
      userParts.push({ inlineData: { mimeType: cleanAudioMime(input.mime ?? 'audio/webm'), data: Buffer.from(input.audio).toString('base64') } });
    } else {
      userParts.push({ text: input.text ?? '' });
    }
    if (shot) userParts.push({ inlineData: { mimeType: 'image/jpeg', data: shot.b64 } });

    const contents: GeminiContent[] = [
      ...past.map((m) => ({ role: (m.role === 'assistant' ? 'model' : 'user') as 'user' | 'model', parts: [{ text: m.text }] })),
      { role: 'user', parts: userParts },
    ];

    let reply = '';
    let silent = false;
    let spokeProgress = false;
    let emittedHeard = '';
    let pendingSay: Promise<void> | null = null;
    const hasEleven = !!(this.cfg().elevenKey ?? '').trim();

    for (let step = 0; step < 12 && !reply && !silent; step++) {
      if (signal.aborted) throw new Error('stopped');
      emit({ op: 'state', state: 'thinking' });

      const j = await this.geminiCall(
        {
          systemInstruction: { role: 'system', parts: [{ text: SYSTEM(pcName, screenDesc) }] },
          contents,
          tools: GEMINI_TOOLS,
          generationConfig: { temperature: 0.15, maxOutputTokens: 512, ...(this.fastThinkingConfig()) },
        },
        signal,
      );

      const cand = (j.candidates as { content?: { parts?: GeminiPart[] } }[] | undefined)?.[0];
      const parts = cand?.content?.parts ?? [];
      if (!parts.length) {
        reply = 'Done.';
        break;
      }

      const calls = parts.filter((p) => p.functionCall?.name);
      if (!calls.length) {
        reply = parts
          .filter((p) => !p.thought && typeof p.text === 'string')
          .map((p) => p.text!)
          .join(' ')
          .trim() || 'Done.';
        break;
      }

      // Preserve exact model parts (including thoughtSignature)
      contents.push({ role: 'model', parts });
      emit({ op: 'state', state: 'acting' });

      const responseParts: GeminiPart[] = [];
      let acted = false;
      let needsVisualCheck = false;

      for (const part of calls) {
        const fc = part.functionCall!;
        const args = (fc.args && typeof fc.args === 'object' ? fc.args : {}) as Record<string, unknown>;

        if (input.audio && !emittedHeard && typeof args.heard === 'string' && args.heard.trim()) {
          emittedHeard = args.heard.trim();
          emit({ op: 'heard', text: emittedHeard });
        }

        if (fc.name === 'ignore_noise') {
          silent = true;
          responseParts.push({ functionResponse: { name: fc.name, response: { result: 'ignored' }, ...(fc.id ? { id: fc.id } : {}) } });
          break;
        }

        if (fc.name === 'finish') {
          reply = String(args.reply ?? '').trim() || 'Done.';
          responseParts.push({ functionResponse: { name: fc.name, response: { result: 'ok' }, ...(fc.id ? { id: fc.id } : {}) } });
          break;
        }

        // Only synthesize extra mid-action progress TTS when ElevenLabs is configured, saving 50% of Gemini TTS quota
        if (hasEleven && !spokeProgress && typeof args.say === 'string' && args.say.trim()) {
          spokeProgress = true;
          const sayText = args.say.trim().slice(0, 140);
          pendingSay = this.speak(sayText, signal)
            .then((voice) => {
              if (!signal.aborted) emit({ op: 'say', text: sayText, audio: voice?.audio, mime: voice?.mime });
            })
            .catch(() => {});
        }

        let result: string;
        try {
          result = await this.exec(fc.name, args, shot, emit, signal);
          acted = true;
          if (!['media', 'clipboard', 'system_power', 'list_installed_apps'].includes(fc.name)) {
            needsVisualCheck = true;
          }
        } catch (e) {
          if (signal.aborted) throw e;
          result = `error: ${(e as Error).message}`;
        }
        responseParts.push({ functionResponse: { name: fc.name, response: { result }, ...(fc.id ? { id: fc.id } : {}) } });
      }

      if (reply || silent) break;

      if (acted) {
        // Strip older inline images and audio from prior turns so token count stays minimal
        for (const c of contents) {
          if (c.role === 'user') {
            c.parts = c.parts.map((p) =>
              p.inlineData?.mimeType?.startsWith('image/')
                ? { text: '[prior screen]' }
                : p.inlineData?.mimeType?.startsWith('audio/') && emittedHeard
                  ? { text: `User said: "${emittedHeard}"` }
                  : p,
            );
          }
        }
        if (needsVisualCheck) {
          await sleep(500, signal);
          shot = await this.screenshot();
          if (shot) {
            responseParts.push({ text: `Screen after action (${shot.w}x${shot.h}):` });
            responseParts.push({ inlineData: { mimeType: 'image/jpeg', data: shot.b64 } });
          }
        }
      }
      contents.push({ role: 'user', parts: responseParts });
    }

    if (silent) return { reply: '', silent: true };
    if (pendingSay) await pendingSay;
    if (!reply) reply = "I've paused after several steps. Want me to keep going?";

    const heardText = input.text || emittedHeard || '(voice command)';
    this.history.set(sessionKey, [...past, { role: 'user' as const, text: heardText }, { role: 'assistant' as const, text: reply }].slice(-8));
    return { reply };
  }

  // ---------------------------------------------------------------- OpenAI fallback agent loop

  private async runOpenAi(sessionKey: string, pcName: string, request: string, emit: (e: AgentEvent) => void, signal: AbortSignal): Promise<string> {
    const c = this.cfg();
    const past = this.history.get(sessionKey) ?? [];
    let shot = await this.screenshot();
    const screenDesc = shot ? `${shot.w}x${shot.h} pixels` : 'no screenshots are available, so rely on apps, links and keyboard';
    const messages: ChatMessage[] = [
      { role: 'system', content: SYSTEM(pcName, screenDesc) },
      ...past.map((m) => ({ role: m.role, content: m.text }) as ChatMessage),
      { role: 'user', content: shot ? [{ type: 'text', text: request }, shot.part] : request },
    ];
    let reply = '';
    let spokeProgress = false;

    for (let step = 0; step < 16 && !reply; step++) {
      if (signal.aborted) throw new Error('stopped');
      emit({ op: 'state', state: 'thinking' });
      const body: Record<string, unknown> = { model: c.chatModel, messages, tools: OPENAI_TOOLS, tool_choice: 'auto', parallel_tool_calls: false };
      if (/^(gpt-5|o\d)/.test(c.chatModel)) body.reasoning_effort = 'low';
      const r = await this.api('/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, signal);
      const j = (await r.json()) as { choices: { message: { content: string | null; tool_calls?: ToolCall[] } }[] };
      const msg = j.choices?.[0]?.message;
      if (!msg) throw new Error('Empty response from the model');
      const calls = msg.tool_calls ?? [];
      if (!calls.length) {
        reply = (msg.content ?? '').trim() || 'Done.';
        break;
      }
      messages.push({ role: 'assistant', content: msg.content ?? null, tool_calls: calls });
      emit({ op: 'state', state: 'acting' });
      let acted = false;
      for (const call of calls) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(call.function.arguments || '{}');
        } catch {
          /* leave empty */
        }
        let result: string;
        try {
          if (call.function.name === 'finish') {
            reply = String(args.reply ?? '').trim() || 'Done.';
            result = 'ok';
          } else if (call.function.name === 'ignore_noise') {
            reply = '';
            return '';
          } else {
            if (!spokeProgress && typeof args.say === 'string' && args.say.trim()) {
              spokeProgress = true;
              const sayText = args.say.trim().slice(0, 140);
              void this.speak(sayText, signal)
                .then((voice) => {
                  if (!signal.aborted) emit({ op: 'say', text: sayText, audio: voice?.audio, mime: voice?.mime });
                })
                .catch(() => {});
            }
            result = await this.exec(call.function.name, args, shot, emit, signal);
            acted = true;
          }
        } catch (e) {
          if (signal.aborted) throw e;
          result = `error: ${(e as Error).message}`;
        }
        messages.push({ role: 'tool', tool_call_id: call.id, content: result });
      }
      if (reply) break;
      if (acted) {
        await sleep(600, signal);
        shot = await this.screenshot();
        for (const m of messages) {
          if (m.role === 'user' && Array.isArray(m.content)) m.content = m.content.map((p) => (p.type === 'image_url' ? { type: 'text', text: '[older screenshot removed]' } : p));
        }
        messages.push({
          role: 'user',
          content: shot ? [{ type: 'text', text: 'Screen after your actions:' }, shot.part] : 'Actions done (no screenshot available).',
        });
      }
    }
    if (!reply) reply = "I've stopped after several steps. Tell me if you want me to keep going.";
    this.history.set(sessionKey, [...past, { role: 'user' as const, text: request }, { role: 'assistant' as const, text: reply }].slice(-16));
    return reply;
  }

  // ---------------------------------------------------------------- Computer-control tool execution

  private async exec(
    name: string,
    a: Record<string, unknown>,
    shot: { w: number; h: number; displayId: string } | null,
    emit: (e: AgentEvent) => void,
    signal: AbortSignal,
  ): Promise<string> {
    const inp = this.deps.input;
    const s = (v: unknown, max = 500) => (typeof v === 'string' ? v.slice(0, max) : '');
    switch (name) {
      case 'open_app': {
        const want = s(a.name, 100).toLowerCase().trim();
        const apps = await this.deps.listApps();
        const app =
          apps.find((x) => x.name.toLowerCase() === want) ??
          apps.find((x) => x.name.toLowerCase().startsWith(want)) ??
          apps.find((x) => x.name.toLowerCase().includes(want)) ??
          apps.find((x) => want.includes(x.name.toLowerCase()) && x.name.length > 3);
        if (app) {
          emit({ op: 'step', text: `Opening ${app.name}` });
          this.deps.launch(app);
          await sleep(1600, signal);
          return `opened ${app.name}`;
        }
        emit({ op: 'step', text: `Searching Start for ${want}` });
        inp.key(KEYS.win, []);
        await sleep(600, signal);
        inp.type(want);
        await sleep(750, signal);
        inp.key(KEYS.enter, []);
        await sleep(1600, signal);
        return `no exact Start Menu entry for "${want}"; launched via Windows Search`;
      }
      case 'open_url': {
        const url = s(a.url, 2000);
        emit({ op: 'step', text: `Opening ${url.replace(/^https?:\/\//, '').split('/')[0]}` });
        if (!this.deps.openUrl(url)) return 'refused: only http(s) links';
        await sleep(1800, signal);
        return 'opened';
      }
      case 'click': {
        if (!shot) return 'no screenshot available';
        const x = Number(a.x) / shot.w;
        const y = Number(a.y) / shot.h;
        if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return `coordinates (${a.x}, ${a.y}) outside screenshot (${shot.w}x${shot.h})`;
        const p = await this.deps.absFor(shot.displayId, x, y);
        if (!p) return 'no display';
        const btn = a.button === 'right' ? 1 : a.button === 'middle' ? 2 : 0;
        emit({ op: 'step', text: btn === 1 ? 'Right-clicking' : a.double ? 'Double-clicking' : 'Clicking' });
        inp.moveAbs(p.nx, p.ny);
        await sleep(50, signal);
        inp.click(btn, a.double ? 2 : 1);
        return `clicked (${Math.round(Number(a.x))}, ${Math.round(Number(a.y))})`;
      }
      case 'move_mouse': {
        if (!shot) return 'no screenshot available';
        const x = Number(a.x) / shot.w;
        const y = Number(a.y) / shot.h;
        if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return 'coordinates outside screenshot';
        const p = await this.deps.absFor(shot.displayId, x, y);
        if (!p) return 'no display';
        emit({ op: 'step', text: 'Moving cursor' });
        inp.moveAbs(p.nx, p.ny);
        await sleep(80, signal);
        return 'moved';
      }
      case 'drag': {
        if (!shot) return 'no screenshot available';
        const fx = Number(a.fromX) / shot.w;
        const fy = Number(a.fromY) / shot.h;
        const tx = Number(a.toX) / shot.w;
        const ty = Number(a.toY) / shot.h;
        if (![fx, fy, tx, ty].every((v) => v >= 0 && v <= 1)) return 'coordinates outside screenshot';
        const p1 = await this.deps.absFor(shot.displayId, fx, fy);
        const p2 = await this.deps.absFor(shot.displayId, tx, ty);
        if (!p1 || !p2) return 'no display';
        emit({ op: 'step', text: 'Dragging' });
        inp.moveAbs(p1.nx, p1.ny);
        await sleep(60, signal);
        inp.button(0, true);
        const steps = 8;
        for (let i = 1; i <= steps; i++) {
          await sleep(25, signal);
          inp.moveAbs(p1.nx + ((p2.nx - p1.nx) * i) / steps, p1.ny + ((p2.ny - p1.ny) * i) / steps);
        }
        await sleep(40, signal);
        inp.button(0, false);
        return 'dragged';
      }
      case 'type_text': {
        const t = s(a.text, 3000);
        if (a.clearFirst) {
          inp.key(KEYS.a, [KEYS.ctrl]);
          await sleep(60, signal);
          inp.key(KEYS.backspace, []);
          await sleep(60, signal);
        }
        const full = a.pressEnter && !t.endsWith('\n') ? `${t}\n` : t;
        emit({ op: 'step', text: `Typing “${t.length > 40 ? t.slice(0, 40) + '…' : t.replace(/\n/g, ' ⏎')}”` });
        inp.type(full);
        if (a.pressEnter || full.includes('\n')) await sleep(500, signal);
        return 'typed';
      }
      case 'press_keys': {
        const keys = (Array.isArray(a.keys) ? a.keys : []).map((k) =>
          String(k)
            .toLowerCase()
            .replace(/^control$/, 'ctrl')
            .replace(/^escape$/, 'esc')
            .replace(/^return$/, 'enter')
            .replace(/^(windows|meta|cmd|super)$/, 'win'),
        );
        const mods = keys.filter((k): k is Modifier => MODIFIERS.includes(k as Modifier));
        const main = keys.filter((k) => !MODIFIERS.includes(k as Modifier));
        if (main.length > 1) return 'press one main key at a time';
        const key = main[0] ?? mods.pop();
        if (!key || KEYS[key] === undefined) return `unknown key ${key}`;
        emit({ op: 'step', text: `Pressing ${[...mods, key].join('+')}` });
        inp.key(KEYS[key], modVks(mods));
        await sleep(250, signal);
        return 'pressed';
      }
      case 'scroll': {
        if (shot && typeof a.x === 'number' && typeof a.y === 'number') {
          const p = await this.deps.absFor(shot.displayId, Number(a.x) / shot.w, Number(a.y) / shot.h);
          if (p) {
            inp.moveAbs(p.nx, p.ny);
            await sleep(40, signal);
          }
        }
        const n = Math.max(1, Math.min(15, Number(a.amount) || 5));
        const d = s(a.direction, 10);
        emit({ op: 'step', text: `Scrolling ${d}` });
        const v = 120 * n;
        inp.scroll(d === 'left' ? -v : d === 'right' ? v : 0, d === 'up' ? v : d === 'down' ? -v : 0);
        return 'scrolled';
      }
      case 'media': {
        const k = s(a.action, 20);
        if (!['playpause', 'next', 'prev', 'volup', 'voldown', 'volmute'].includes(k)) return 'unknown media action';
        emit({
          op: 'step',
          text: { playpause: 'Play / pause', next: 'Next track', prev: 'Previous track', volup: 'Volume up', voldown: 'Volume down', volmute: 'Mute' }[k]!,
        });
        const count = k === 'volup' || k === 'voldown' ? Math.max(1, Math.min(25, Number(a.steps) || 5)) : 1;
        for (let i = 0; i < count; i++) inp.key(KEYS[k], []);
        return 'ok';
      }
      case 'clipboard': {
        const act = s(a.action, 10);
        if (act === 'get') {
          emit({ op: 'step', text: 'Reading clipboard' });
          const txt = await inp.getClipboard();
          return txt ? `clipboard: ${txt.slice(0, 4000)}` : 'clipboard is empty';
        }
        if (act === 'set') {
          const txt = s(a.text, 20000);
          emit({ op: 'step', text: 'Copying to clipboard' });
          await inp.setClipboard(txt);
          return 'copied to clipboard';
        }
        return 'unknown clipboard action';
      }
      case 'list_installed_apps': {
        const apps = await this.deps.listApps();
        return apps.map((x) => x.name).slice(0, 120).join(', ') || 'none listed';
      }
      case 'system_power': {
        const act = s(a.action, 20) as SystemAction;
        if (!SYSTEM_ACTIONS.includes(act)) return 'unknown system action';
        emit({ op: 'step', text: act === 'lock' ? 'Locking computer' : act === 'sleep' ? 'Putting computer to sleep' : 'Turning display off' });
        inp.system(act);
        return 'ok';
      }
      case 'wait':
        await sleep(Math.max(0.2, Math.min(8, Number(a.seconds) || 1)) * 1000, signal);
        return 'waited';
    }
    return `unknown tool ${name}`;
  }
}

function extractGeminiText(j: Record<string, unknown>): string {
  const parts = (j.candidates as { content?: { parts?: GeminiPart[] } }[] | undefined)?.[0]?.content?.parts ?? [];
  return parts
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text!)
    .join(' ');
}

/** Wrap raw 16-bit little-endian mono PCM bytes in a standard 44-byte RIFF WAVE header. */
export function pcm16ToWav(pcm: Uint8Array, sampleRate = 24000): Uint8Array {
  const channels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = pcm.byteLength;
  const out = new Uint8Array(44 + dataSize);
  const v = new DataView(out.buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[off + i] = s.charCodeAt(i);
  };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true); // PCM chunk size
  v.setUint16(20, 1, true); // format = 1 (PCM)
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, byteRate, true);
  v.setUint16(32, blockAlign, true);
  v.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  v.setUint32(40, dataSize, true);
  out.set(pcm, 44);
  return out;
}
