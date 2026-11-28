import { describe, expect, it } from 'vitest';
import { Assistant, geminiEndpoint, pcm16ToWav, pickModel, type AgentEvent, type AiConfig } from '../agent/assistant';
import { DryRunInput } from '../agent/input';

const cfg = (over: Partial<AiConfig> = {}): AiConfig => ({
  geminiKey: '',
  geminiModel: 'gemini-2.5-flash',
  openaiKey: 'sk-test',
  baseUrl: 'http://mock/v1',
  chatModel: 'gpt-4o',
  sttModel: 'whisper-1',
  ttsModel: 'tts-1',
  ttsVoice: 'alloy',
  elevenKey: '',
  elevenVoice: '',
  ...over,
});

/** Fake OpenAI: replays a scripted list of tool calls and records requests. */
function mockApi(plan: [string, object][]) {
  const seen: { url: string; body: unknown; auth: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    seen.push({ url, body, auth: String((init.headers as Record<string, string>)?.Authorization ?? '') });
    if (url.endsWith('/chat/completions')) {
      const done = (body as { messages: { role: string }[] }).messages.filter((m) => m.role === 'tool').length;
      const [name, args] = plan[Math.min(done, plan.length - 1)];
      return Response.json({ choices: [{ message: { content: null, tool_calls: [{ id: `c${done}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] });
    }
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'gpt-4o' }, { id: 'gpt-5' }, { id: 'whisper-1' }] });
    if (url.endsWith('/audio/speech')) return new Response(new Uint8Array([1, 2, 3]));
    if (url.endsWith('/audio/transcriptions')) return Response.json({ text: ' open notepad ' });
    if (url.includes('elevenlabs.io/v1/text-to-speech')) return new Response(new Uint8Array([9, 9]));
    if (url.includes('elevenlabs.io/v1/voices')) return Response.json({ voices: [{ voice_id: 'v1', name: 'Rachel' }] });
    return new Response('nope', { status: 404 });
  }) as unknown as typeof fetch;
  return { f, seen };
}

/** Fake Gemini + ElevenLabs API: replays scripted functionCall steps and preserves thoughtSignature check. */
function mockGeminiApi(plan: [string, object][], transcript = 'open spotify and play jazz') {
  const seen: { url: string; body: Record<string, unknown>; googKey: string }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const headers = (init.headers ?? {}) as Record<string, string>;
    if (url.includes('elevenlabs.io/v1/text-to-speech')) {
      return new Response(new Uint8Array([7, 8, 9]));
    }
    if (url.includes('elevenlabs.io/v1/voices')) {
      return Response.json({ voices: [{ voice_id: '21m00Tcm4TlvDq8ikWAM', name: 'Rachel' }] });
    }
    const body = JSON.parse(String(init.body || '{}')) as Record<string, unknown>;
    seen.push({ url, body, googKey: String(headers['x-goog-api-key'] ?? '') });

    // Gemini native TTS call
    if (url.includes('tts')) {
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.from([1, 2, 3, 4]).toString('base64') } }],
            },
          },
        ],
      });
    }

    // Transcription call has no tools
    if (!body.tools) {
      return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: transcript }] } }] });
    }

    const contents = body.contents as { role: string; parts: { functionResponse?: unknown; thoughtSignature?: string }[] }[];
    // Verify thoughtSignature was preserved on any prior model turns
    for (const c of contents) {
      if (c.role === 'model') {
        expect(c.parts[0].thoughtSignature).toBe('sig-test-123');
      }
    }
    const done = contents.filter((c) => c.role === 'user' && c.parts.some((p) => p.functionResponse)).length;
    const [name, args] = plan[Math.min(done, plan.length - 1)];
    return Response.json({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ functionCall: { name, args }, thoughtSignature: 'sig-test-123' }],
          },
        },
      ],
    });
  }) as unknown as typeof fetch;
  return { f, seen };
}

function make(plan: [string, object][], over: Partial<AiConfig> = {}, customFetch?: typeof fetch) {
  const input = new DryRunInput();
  const api = mockApi(plan);
  const launched: string[] = [];
  const opened: string[] = [];
  const a = new Assistant({
    config: () => cfg(over),
    input,
    displays: async () => [{ id: '1', label: 'Main', primary: true, width: 1920, height: 1080, scale: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } }] as never,
    snapshot: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x03, 0x00, 0x05, 0x56, 0x03, 0xff, 0xd9]),
    absFor: async (_d, x, y) => ({ nx: Math.round(x * 65535), ny: Math.round(y * 65535) }),
    listApps: async () => [{ id: 'notepad', name: 'Notepad' }, { id: 'spotify', name: 'Spotify' }] as never,
    launch: (app) => launched.push(app.name),
    openUrl: (u) => (opened.push(u), u.startsWith('http')),
    log: () => {},
    fetch: customFetch ?? api.f,
  });
  return { a, input, api, launched, opened };
}

describe('assistant', () => {
  it('routes Gemini keys to Developer API first with Vertex AI Express fallback support', () => {
    expect(geminiEndpoint('AIzaSyTest123', 'gemini-2.5-flash')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
    expect(geminiEndpoint('AQ.Ab8RN6TestKey', 'gemini-2.5-flash')).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
    expect(geminiEndpoint('AQ.Ab8RN6TestKey', 'gemini-2.5-flash', 'generateContent', '', true)).toBe(
      'https://aiplatform.googleapis.com/v1beta1/publishers/google/models/gemini-2.5-flash:generateContent',
    );
  });

  it('runs a multimodal Gemini voice + screenshot + ElevenLabs progress loop on the PC', async () => {
    const gem = mockGeminiApi([
      ['open_app', { name: 'spotify', say: 'Opening Spotify now.', heard: 'open spotify and play jazz' }],
      ['click', { x: 480, y: 270 }],
      ['media', { action: 'volup', steps: 3 }],
      ['finish', { reply: 'Playing jazz on Spotify and turned it up.' }],
    ]);
    const { a, input, launched } = make([], { geminiKey: 'AQ.Ab8RN6TestKey', openaiKey: '', elevenKey: 'xi-test' }, gem.f);
    const events: AgentEvent[] = [];
    const res = await a.runVoice('dev1', 'PC', new Uint8Array([1, 2, 3, 4]), 'audio/webm;codecs=opus', (e) => events.push(e), new AbortController().signal);
    expect(res.reply).toBe('Playing jazz on Spotify and turned it up.');
    expect(launched).toEqual(['Spotify']);
    expect(input.events.some((e) => e.startsWith('click 0 x1'))).toBe(true);
    expect(events.some((e) => e.op === 'heard' && e.text === 'open spotify and play jazz')).toBe(true);
    // Wait a tick for async spoken progress
    await new Promise((r) => setTimeout(r, 20));
    expect(events.some((e) => e.op === 'say' && e.text === 'Opening Spotify now.')).toBe(true);
    expect(gem.seen.every((s) => s.googKey === 'AQ.Ab8RN6TestKey' && s.url.includes('generativelanguage.googleapis.com'))).toBe(true);
  }, 20000);

  it('ignores pure background noise in hands-free voice mode via ignore_noise', async () => {
    const gem = mockGeminiApi([['ignore_noise', {}]], '');
    const { a } = make([], { geminiKey: 'AIzaSyTest', openaiKey: '' }, gem.f);
    const res = await a.runVoice('dev1', 'PC', new Uint8Array([0, 0]), 'audio/webm', () => {}, new AbortController().signal);
    expect(res.silent).toBe(true);
    expect(res.reply).toBe('');
  });

  it('runs a tool-calling loop against the computer (OpenAI fallback) and returns the reply', async () => {
    const { a, input, api, launched } = make([
      ['open_app', { name: 'notepad' }],
      ['type_text', { text: 'hello' }],
      ['press_keys', { keys: ['ctrl', 's'] }],
      ['finish', { reply: 'Typed hello in Notepad and saved.' }],
    ]);
    const events: AgentEvent[] = [];
    const reply = await a.run('dev1', 'PC', 'write hello in notepad', (e) => events.push(e), new AbortController().signal);
    expect(reply).toBe('Typed hello in Notepad and saved.');
    expect(launched).toEqual(['Notepad']);
    expect(input.events).toContain('type 5 chars');
    expect(input.events.some((e) => e.startsWith('key '))).toBe(true);
    expect(events.filter((e) => e.op === 'step').map((e) => (e as { text: string }).text)).toEqual(['Opening Notepad', 'Typing “hello”', 'Pressing ctrl+s']);
    expect(api.seen.every((s) => s.auth === 'Bearer sk-test')).toBe(true);
  }, 20000);

  it('stops when aborted', async () => {
    const { a } = make([['wait', { seconds: 5 }]]);
    const ctl = new AbortController();
    const p = a.run('dev1', 'PC', 'wait', () => {}, ctl.signal);
    setTimeout(() => ctl.abort(), 50);
    await expect(p).rejects.toThrow();
  });

  it('refuses non-web links from the model', async () => {
    const { a, opened } = make([
      ['open_url', { url: 'file:///C:/Windows/System32/cmd.exe' }],
      ['finish', { reply: 'ok' }],
    ]);
    await a.run('d', 'PC', 'x', () => {}, new AbortController().signal);
    expect(opened.every((u) => !u.startsWith('http'))).toBe(true);
  }, 10000);

  it('transcribes, speaks (ElevenLabs or OpenAI) and lists ElevenLabs voices', async () => {
    const { a } = make([]);
    expect(await a.transcribe(new Uint8Array(2000), 'audio/webm', new AbortController().signal)).toBe('open notepad');
    expect((await a.speak('hi'))?.audio).toEqual(new Uint8Array([1, 2, 3]));
    const el = make([], { elevenKey: 'xi' });
    expect((await el.a.speak('hi'))?.audio).toEqual(new Uint8Array([9, 9]));
    expect(await el.a.listElevenVoices()).toEqual([{ id: 'v1', name: 'Rachel' }]);
    expect(pickModel(['gpt-4o', 'gpt-5'], ['gpt-5.1', 'gpt-5', 'gpt-4o'], 'x')).toBe('gpt-5');
    expect(pickModel([], ['gpt-5'], 'fallback')).toBe('fallback');
  });

  it('synthesizes WAV speech with Gemini native TTS when ElevenLabs is not configured', async () => {
    const gem = mockGeminiApi([]);
    const { a } = make([], { geminiKey: 'AQ.Ab8RN6TestKey', openaiKey: '', elevenKey: '' }, gem.f);
    const out = await a.speak('Hello from Gemini voice');
    expect(out?.mime).toBe('audio/wav');
    expect(out?.audio.byteLength).toBe(48); // 44-byte RIFF WAVE header + 4 PCM bytes
    expect(Buffer.from(out!.audio.slice(0, 4)).toString('ascii')).toBe('RIFF');
    expect(pcm16ToWav(new Uint8Array([0, 0]), 24000).byteLength).toBe(46);
  });

  it('is off without a key', () => {
    const { a } = make([], { geminiKey: '', openaiKey: '' });
    expect(a.configured).toBe(false);
  });
});
