import { describe, expect, it, vi } from 'vitest';
import { functionCall, functionResult, message, record, type ContextRecord } from 'cortico/protocol/open-responses/context.ts';
import type { StreamEvent } from 'cortico/protocol/open-responses/index.ts';
import { BYPASS_SIGNATURE, GeminiResponseAssembly, FILLER_USER_TEXT, geminiInput, geminiMeters, geminiRequest, thinkingConfig } from '../src/gemini/wire.ts';
import { GeminiProvider } from '../src/gemini/client.ts';

const origin = { instance: 'g', module: 'gemini', model: 'gemini-3.8-flash', compatibilityDomain: 'account-1' };
const request = { model: origin.model };

function turn(responseId: string, signature: string | null, ...items: ContextRecord[]): ContextRecord[] {
  const reasoning = signature === null ? [] : [record({ type: 'reasoning', id: `rs_${responseId}`, summary: [], encrypted_content: signature })];
  return [...reasoning, ...items].map(entry => ({ ...entry, context: { ...entry.context, responseId, origin } }));
}

describe('geminiInput', () => {
  // Gemini rejects a request whose last turn is a model turn.
  it('replays one model turn per response with its signature on the first function call, and ends on a user turn', () => {
    const context = [
      message('system', 'sys'), message('user', 'hi'),
      ...turn('r1', 'SIG-1', message('assistant', 'looking'), functionCall('c1', 'look', '{"at":"sky"}'), functionCall('c2', 'say', '{}')),
      functionResult('c1', 'blue'), functionResult('c2', 'said'),
      ...turn('r2', 'SIG-2', message('assistant', 'done')),
    ];
    const { contents, systemInstruction } = geminiInput(request, { context, origin });
    expect(systemInstruction).toEqual({ role: 'user', parts: [{ text: 'sys' }] });
    expect(contents.map(content => content.role)).toEqual(['user', 'model', 'user', 'model', 'user']);
    expect(contents[1].parts).toEqual([
      { text: 'looking' },
      { functionCall: { name: 'look', args: { at: 'sky' }, id: 'c1' }, thoughtSignature: 'SIG-1' },
      { functionCall: { name: 'say', args: {}, id: 'c2' } },
    ]);
    expect(contents[2].parts.map(part => part.functionResponse)).toEqual([
      { name: 'look', id: 'c1', response: { output: 'blue' } }, { name: 'say', id: 'c2', response: { output: 'said' } }]);
    expect(contents[3].parts).toEqual([{ text: 'done', thoughtSignature: 'SIG-2' }]);
    expect(contents[4]).toEqual({ role: 'user', parts: [{ text: FILLER_USER_TEXT }] });
  });

  it('puts the documented bypass signature on calls whose signature is foreign, dropped or absent', () => {
    const foreign = turn('r1', 'OTHER', functionCall('c1', 'look', '{}'));
    foreign.forEach(entry => { entry.context.origin = { ...origin, compatibilityDomain: 'account-2' }; });
    const cases = [
      { context: foreign, options: {} },
      { context: turn('r1', 'SIG', functionCall('c1', 'look', '{}')), options: { keepThinking: () => false } },
      { context: [functionCall('c1', 'look', '{}')], options: {} },
    ];
    for (const { context, options } of cases) {
      const { contents } = geminiInput(request, { context: [message('user', 'go'), ...context, functionResult('c1', 'ok')], origin }, options);
      expect(contents[1].parts[0].thoughtSignature).toBe(BYPASS_SIGNATURE);
    }
  });

  it('opens with a user turn when the context starts on a model turn', () => {
    const { contents } = geminiInput(request, { context: [functionCall('c1', 'look', '{}'), functionResult('c1', 'ok')], origin });
    expect(contents[0]).toEqual({ role: 'user', parts: [{ text: FILLER_USER_TEXT }] });
    expect(contents.map(content => content.role)).toEqual(['user', 'model', 'user']);
  });

  it('attaches blob media as inline data when images are enabled, and merges adjacent user turns', () => {
    const shot = { ...message('user', 'look'), context: { blobs: [{ handle: 'h1', mime: 'image/png' }] } } as ContextRecord;
    const media = { enabled: () => true, read: (handle: string) => handle === 'h1' ? Buffer.from('png') : null };
    const { contents } = geminiInput(request, { context: [message('user', 'a'), shot], origin }, { media });
    expect(contents).toEqual([{ role: 'user', parts: [{ text: 'a' }, { text: 'look' }, { inlineData: { mimeType: 'image/png', data: Buffer.from('png').toString('base64') } }] }]);
    const off = geminiInput(request, { context: [shot], origin }, { media: { ...media, enabled: () => false } });
    expect(off.contents[0].parts).toEqual([{ text: 'look' }]);
  });

  it('rejects a function output with no preceding call', () => {
    expect(() => geminiInput(request, { context: [functionResult('lost', 'x')], origin })).toThrow(/no preceding call/);
  });
});

describe('geminiRequest', () => {
  it('maps tools, tool choice, sampling and thinking', () => {
    const body = geminiRequest({ model: origin.model, temperature: 1, max_output_tokens: 900, reasoning: { effort: 'high' }, tool_choice: 'required',
      tools: [{ type: 'function', name: 'look', description: 'd', parameters: { type: 'object', oneOf: [{ required: ['at'] }] } }] },
    { context: [message('user', 'hi')] });
    expect(body.generationConfig).toEqual({ maxOutputTokens: 900, thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } });
    expect(body.tools).toEqual([{ functionDeclarations: [{ name: 'look', description: 'd', parametersJsonSchema: { type: 'object', oneOf: [{ required: ['at'] }] } }] }]);
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } });
  });

  // Gemini 3+ cannot turn thinking off completely: thinking off sends the floor with includeThoughts: false.
  it('sends the thinking floor without thoughts for thinking off, budgets on 2.5, and omits thinkingConfig on non-2.5/non-3+ models', () => {
    expect(thinkingConfig({ model: 'gemini-3-flash', thinking: false })).toEqual({ includeThoughts: false, thinkingLevel: 'low' });
    expect(thinkingConfig({ model: 'gemini-3-flash-lite', thinking: false })).toEqual({ includeThoughts: false, thinkingLevel: 'minimal' });
    expect(thinkingConfig({ model: 'gemini-3.8-flash', thinking: true, reasoningEffort: 'none' })).toEqual({ includeThoughts: false, thinkingLevel: 'low' });
    expect(thinkingConfig({ model: 'gemini-3.5-flash-lite', thinking: true, reasoningEffort: 'none' })).toEqual({ includeThoughts: false, thinkingLevel: 'minimal' });
    expect(thinkingConfig({ model: 'gemini-4-hydrogen', thinking: true, reasoningEffort: 'max' })).toEqual({ includeThoughts: true, thinkingLevel: 'xhigh' });
    expect(thinkingConfig({ model: 'gemini-4-helium', thinking: true, reasoningEffort: 'max' })).toEqual({ includeThoughts: true, thinkingLevel: 'xhigh' });
    expect(thinkingConfig({ model: 'gemini-helium', thinking: true, reasoningEffort: 'max' })).toEqual({ includeThoughts: true, thinkingLevel: 'xhigh' });
    expect(thinkingConfig({ model: 'gemini-4-helium', thinking: false })).toEqual({ includeThoughts: false, thinkingLevel: 'minimal' });
    expect(thinkingConfig({ model: 'gemini-helium', thinking: true, reasoningEffort: 'off' })).toEqual({ includeThoughts: false, thinkingLevel: 'minimal' });
    expect(thinkingConfig({ model: 'gemini-4-helium', thinking: true, reasoningEffort: 'minimal' })).toEqual({ includeThoughts: true, thinkingLevel: 'minimal' });
    expect(thinkingConfig({ model: 'gemini-4-helium', thinking: true, reasoningEffort: 'xhigh' })).toEqual({ includeThoughts: true, thinkingLevel: 'xhigh' });
    expect(thinkingConfig({ model: 'gemini-4-carbon', thinking: true, reasoningEffort: 'max' })).toEqual({ includeThoughts: true, thinkingLevel: 'high' });
    // Explicit custom levels pass through verbatim without whitelist downgrade
    expect(thinkingConfig({ model: 'gemini-4-carbon', thinking: true, reasoningEffort: 'xhigh' })).toEqual({ includeThoughts: true, thinkingLevel: 'xhigh' });
    expect(thinkingConfig({ model: 'gemini-4-carbon', thinking: true, reasoningEffort: 'future-tier' })).toEqual({ includeThoughts: true, thinkingLevel: 'future-tier' });
    expect(thinkingConfig({ model: 'gemini-10-pro', thinking: true, reasoningEffort: 'high' })).toEqual({ includeThoughts: true, thinkingLevel: 'high' });
    expect(thinkingConfig({ model: 'models/gemini-3.1-pro-preview', thinking: true, reasoningEffort: 'medium' })).toEqual({ includeThoughts: true, thinkingLevel: 'medium' });
    expect(thinkingConfig({ model: 'gemini-2.5-flash', thinking: false })).toEqual({ includeThoughts: false, thinkingBudget: 0 });
    expect(thinkingConfig({ model: 'gemini-2.5-pro', thinking: false })).toEqual({ includeThoughts: false, thinkingBudget: 128 });
    expect(thinkingConfig({ model: 'google/gemini-2.5-flash', thinking: true, reasoningEffort: 'high' })).toEqual({ includeThoughts: true, thinkingBudget: 16384 });
    expect(thinkingConfig({ model: 'gemini-2.5-flash', thinking: true, reasoningEffort: 'max' })).toEqual({ includeThoughts: true, thinkingBudget: 24576 });
    expect(thinkingConfig({ model: 'gemini-2.5-flash', thinking: true })).toEqual({ includeThoughts: true, thinkingBudget: -1 });
    expect(thinkingConfig({ model: 'gemini-2.5-flash', thinking: true, reasoningEffort: 'medium' })).toEqual({ includeThoughts: true, thinkingBudget: 8192 });
    expect(thinkingConfig({ model: 'gemini-4-hydrogen', thinking: true, reasoningEffort: 'medium' })).toEqual({ includeThoughts: true, thinkingLevel: 'medium' });
    // Gemini 1.x / 2.0, Gemma, experimental, and unknown relay models do not receive thinkingConfig
    expect(thinkingConfig({ model: 'gemini-2.0-flash', thinking: true })).toBeUndefined();
    expect(thinkingConfig({ model: 'models/gemini-1.5-pro', thinking: false })).toBeUndefined();
    expect(thinkingConfig({ model: 'gemma-3-27b-it', thinking: true, reasoningEffort: 'high' })).toBeUndefined();
    expect(thinkingConfig({ model: 'gemini-exp-1206', thinking: true, reasoningEffort: 'high' })).toBeUndefined();
    expect(thinkingConfig({ model: 'custom-relay-model', thinking: true, reasoningEffort: 'low' })).toBeUndefined();
    const g20Body = geminiRequest(
      { model: 'gemini-2.0-flash' },
      { context: [message('user', 'hi')] },
    );
    expect((g20Body.generationConfig as Record<string, unknown>).thinkingConfig).toBeUndefined();
  });

  it('skips native googleSearch/urlContext on companion-aux.* roles and json_schema responses, and uses only 4 universal safety categories', () => {
    const auxBody = geminiRequest(
      { model: 'gemini-4-hydrogen' },
      { context: [message('user', 'extract')], role: 'companion-aux.memory' },
      { native: { safetyMode: 'relaxed', googleSearch: true, urlContext: true } },
    );
    expect(auxBody.tools).toBeUndefined();
    expect((auxBody.safetySettings as Array<{ category: string }>).map((s) => s.category)).not.toContain('HARM_CATEGORY_CIVIC_INTEGRITY');

    const jsonBody = geminiRequest(
      { model: 'gemini-4-hydrogen', text: { format: { type: 'json_schema', name: 'x', schema: { type: 'object' } } } },
      { context: [message('user', 'json')] },
      { native: { googleSearch: true, urlContext: true } },
    );
    expect(jsonBody.tools).toBeUndefined();
  });

  it('attaches Gemini native safetySettings, mediaResolution, googleSearch, urlContext, and captures groundingMetadata', () => {
    const body = geminiRequest(
      { model: 'gemini-4-hydrogen', reasoning: { effort: 'medium' }, tools: [{ type: 'function', name: 'look', description: 'd', parameters: { type: 'object', properties: {} } }] },
      { context: [message('user', '查一下攻略')] },
      { native: { safetyMode: 'relaxed', mediaResolution: 'high', googleSearch: true, urlContext: true } },
    );
    expect(body.generationConfig).toMatchObject({
      mediaResolution: 'MEDIA_RESOLUTION_HIGH',
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'medium' },
    });
    expect(Array.isArray(body.safetySettings)).toBe(true);
    expect((body.safetySettings as Array<{ threshold: string }>).every((s) => s.threshold === 'BLOCK_NONE')).toBe(true);
    expect(body.tools).toEqual([
      { functionDeclarations: [{ name: 'look', description: 'd', parametersJsonSchema: { type: 'object', properties: {} } }] },
      { googleSearch: {} },
      { urlContext: {} },
    ]);

    // Grounding metadata is preserved on meters().native
    const { meters } = assemble([{
      candidates: [{
        content: { role: 'model', parts: [{ text: '攻略如下' }] },
        groundingMetadata: { webSearchQueries: ['boss 攻略'], groundingChunks: [{ web: { uri: 'https://wiki.example', title: 'Wiki' } }] },
        finishReason: 'STOP',
      }],
    }]);
    expect((meters.native as Record<string, unknown>)?.groundingMetadata).toMatchObject({
      webSearchQueries: ['boss 攻略'],
    });
  });
});

function assemble(chunks: unknown[]) {
  const assembly = new GeminiResponseAssembly(request);
  const events: StreamEvent[] = [];
  for (const chunk of chunks) assembly.feed(chunk, event => events.push(event));
  const response = assembly.finish(event => events.push(event));
  return { response, events, meters: assembly.meters() };
}

describe('GeminiResponseAssembly', () => {
  it('turns thoughts, text and signed calls into reasoning, message and function Items', () => {
    const { response, meters } = assemble([
      { responseId: 'R1', modelVersion: 'gemini-x-flash', candidates: [{ content: { role: 'model', parts: [{ text: 'plan', thought: true }] } }] },
      { candidates: [{ content: { role: 'model', parts: [{ text: 'on it' }] } }] },
      { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'look', args: { at: 'sky' } }, thoughtSignature: 'SIG' }, { functionCall: { name: 'say', args: {} } }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1000, cachedContentTokenCount: 800, candidatesTokenCount: 20, thoughtsTokenCount: 30, totalTokenCount: 1050 } },
    ]);
    expect(response).toMatchObject({ id: 'R1', status: 'completed', usage: { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 800 }, output_tokens_details: { reasoning_tokens: 30 } } });
    expect(response.output.map(item => item.type)).toEqual(['reasoning', 'message', 'function_call', 'function_call']);
    expect(response.output[0]).toMatchObject({ encrypted_content: 'SIG', content: [{ type: 'reasoning_text', text: 'plan' }] });
    expect(response.output[2]).toMatchObject({ name: 'look', arguments: '{"at":"sky"}' });
    expect(meters).toMatchObject({ input: 1000, cachedInput: 800, uncachedInput: 200, output: 50, reasoning: 30 });
  });

  it('round-trips: the assembled output replays with the same signature on the same call', () => {
    const { response } = assemble([{ candidates: [{ content: { parts: [{ functionCall: { name: 'look', args: {}, id: 'c1' }, thoughtSignature: 'SIG' }] }, finishReason: 'STOP' }] }]);
    const replay = response.output.map(item => record(item, { responseId: response.id, origin }));
    const { contents } = geminiInput(request, { context: [message('user', 'go'), ...replay, functionResult('c1', 'ok')], origin });
    expect(contents[1].parts).toEqual([{ functionCall: { name: 'look', args: {}, id: 'c1' }, thoughtSignature: 'SIG' }]);
  });

  it('ends incomplete on MAX_TOKENS and failed on a malformed call', () => {
    const cut = assemble([{ candidates: [{ content: { parts: [{ text: 'half' }] }, finishReason: 'MAX_TOKENS' }] }]).response;
    expect(cut).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } });
    expect(cut.output[0]).toMatchObject({ status: 'incomplete' });
    const bad = assemble([{ candidates: [{ content: { parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'bad call' }] }]).response;
    expect(bad).toMatchObject({ status: 'failed', error: { code: 'MALFORMED_FUNCTION_CALL', message: 'bad call' } });
  });

  it('keeps the finish reason of an empty completion in the native meters', () => {
    const { response, meters } = assemble([{ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, totalTokenCount: 100 } }]);
    expect(response).toMatchObject({ status: 'completed', output: [] });
    expect(meters).toMatchObject({ output: 0, native: { promptTokenCount: 100, finishReason: 'STOP' } });
    const bad = assemble([{ candidates: [{ content: { parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'bad call' }] }]).meters;
    expect(bad.native).toEqual({ finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'bad call' });
  });

  it('rejects a stream that ends without a finish reason', () => {
    expect(() => assemble([{ candidates: [{ content: { parts: [{ text: 'x' }] } }] }])).toThrow(/finishReason/);
  });
});

describe('geminiMeters', () => {
  it('reads omitted cache and thought counts as zero only when the prompt count is present', () => {
    expect(geminiMeters({ promptTokenCount: 10, candidatesTokenCount: 2 })).toMatchObject({ input: 10, cachedInput: 0, uncachedInput: 10, output: 2, reasoning: 0, total: 12 });
    expect(geminiMeters({})).toMatchObject({ input: null, output: null });
  });
});

describe('geminiInput attachments', () => {
  const withBlobs = (text: string, blobs: Array<{ handle: string; mime: string }>) =>
    ({ ...message('user', text), context: { blobs: blobs.map(b => ({ ...b, fallbackText: text })) } }) as ContextRecord;
  const inline = (contents: ReturnType<typeof geminiInput>['contents']) =>
    contents.flatMap(content => content.parts).flatMap(part => part.inlineData ? [part.inlineData] : []);

  it('sends audio and video as inline data under the type Gemini documents, and leaves out types it cannot take', () => {
    const bytes: Record<string, Buffer> = { wav: Buffer.from('RIFF-wav'), mp3: Buffer.from('ID3-mp3'), mp4: Buffer.from('mp4'), zip: Buffer.from('PK') };
    const media = { enabled: () => true, read: (handle: string) => bytes[handle] ?? null };
    const context = [withBlobs('heard', [
      { handle: 'wav', mime: 'audio/x-wav' }, { handle: 'mp3', mime: 'audio/mpeg' }, { handle: 'mp4', mime: 'video/mp4' }, { handle: 'zip', mime: 'application/zip' },
    ])];
    const { contents } = geminiInput(request, { context, origin }, { media });
    expect(inline(contents)).toEqual([
      { mimeType: 'audio/wav', data: bytes.wav.toString('base64') },
      { mimeType: 'audio/mp3', data: bytes.mp3.toString('base64') },
      { mimeType: 'video/mp4', data: bytes.mp4.toString('base64') },
    ]);
    expect(contents[0].parts[0]).toEqual({ text: 'heard' });
  });

  it('sends no attachment while the endpoint is not multimodal', () => {
    const media = { enabled: () => false, read: () => Buffer.from('RIFF') };
    const { contents } = geminiInput(request, { context: [withBlobs('heard', [{ handle: 'a', mime: 'audio/wav' }])], origin }, { media });
    expect(inline(contents)).toEqual([]);
  });
});

describe('GeminiProvider', () => {
  const okReply = () => new Response(JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  it('strips a leading models/ prefix from request.model in the request URL', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(String(url));
      return okReply();
    });
    try {
      const client = new GeminiProvider({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'test-key' });
      await client.respond({ model: 'models/gemini-2.5-flash', input: [] }, { context: [message('user', 'hi')] });
      expect(urls).toEqual(['https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('propagates HTTP 400 directly on the first request without silently stripping googleSearch/urlContext', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      return new Response(JSON.stringify({ error: { code: 400, message: 'Tool use with function calling is unsupported' } }), {
        status: 400, headers: { 'content-type': 'application/json' },
      });
    });
    try {
      const client = new GeminiProvider({
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'test-key',
        nativeOptions: () => ({ googleSearch: true, urlContext: true }),
      });
      await expect(client.respond({
        model: 'gemini-2.5-flash',
        input: [],
        tools: [{ type: 'function', name: 'look', description: 'd', parameters: { type: 'object', properties: {} } }],
      }, { context: [message('user', 'hi')] })).rejects.toMatchObject({ status: 400 });
      expect(bodies).toHaveLength(1);
      expect(bodies[0].tools).toEqual([
        { functionDeclarations: [{ name: 'look', description: 'd', parametersJsonSchema: { type: 'object', properties: {} } }] },
        { googleSearch: {} },
        { urlContext: {} },
      ]);
      expect(bodies[0].toolConfig).toEqual({ includeServerSideToolInvocations: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('merges includeServerSideToolInvocations with functionCallingConfig only when built-in tools and function declarations coexist', () => {
    const fnTool = [{ type: 'function' as const, name: 'look', description: 'd', parameters: { type: 'object', properties: {} } }];
    const mixed = geminiRequest(
      { model: 'gemini-3-flash-preview', input: [], tools: fnTool, tool_choice: 'auto' },
      { context: [message('user', 'hi')] },
      { native: { googleSearch: true } },
    );
    expect(mixed.toolConfig).toEqual({
      functionCallingConfig: { mode: 'AUTO' },
      includeServerSideToolInvocations: true,
    });

    const fnOnly = geminiRequest(
      { model: 'gemini-3-flash-preview', input: [], tools: fnTool },
      { context: [message('user', 'hi')] },
      { native: { googleSearch: false } },
    );
    expect(fnOnly.toolConfig).toBeUndefined();

    const searchOnly = geminiRequest(
      { model: 'gemini-3-flash-preview', input: [] },
      { context: [message('user', 'hi')] },
      { native: { googleSearch: true } },
    );
    expect(searchOnly.toolConfig).toBeUndefined();

    // tool_choice: 'none' or forced 'required' / named function must not attach built-in search or includeServerSideToolInvocations
    const noneChoice = geminiRequest(
      { model: 'gemini-3-flash-preview', input: [], tools: fnTool, tool_choice: 'none' },
      { context: [message('user', 'hi')] },
      { native: { googleSearch: true, urlContext: true } },
    );
    expect(noneChoice.tools).toHaveLength(1);
    expect(noneChoice.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });

    const requiredChoice = geminiRequest(
      { model: 'gemini-3-flash-preview', input: [], tools: fnTool, tool_choice: 'required' },
      { context: [message('user', 'hi')] },
      { native: { googleSearch: true } },
    );
    expect(requiredChoice.tools).toHaveLength(1);
    expect(requiredChoice.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY' } });
  });

  it('ignores server-side toolCall/toolResponse parts and does not leak their thoughtSignature onto assistant text', () => {
    const assembly = new GeminiResponseAssembly(request);
    assembly.feed({
      candidates: [{
        content: {
          role: 'model',
          parts: [
            { text: 'checking search', thought: true },
            { toolCall: { id: 'srv-1', toolType: 'GOOGLE_SEARCH_WEB', args: { query: 'weather' } }, thoughtSignature: 'sig-server-tool' },
            { toolResponse: { id: 'srv-1', response: { results: [] } } },
            { text: 'It is sunny.' },
          ],
        },
        finishReason: 'STOP',
      }],
    }, () => {});
    const res = assembly.finish(() => {});
    const reasoning = res.output.find((item) => item.type === 'reasoning') as { encrypted_content?: string } | undefined;
    expect(reasoning?.encrypted_content).toBeUndefined();
    expect(res.output.some((item) => item.type === 'function_call')).toBe(false);
  });

  it('treats uppercase/padded OFF and NONE as thinking disabled across Gemini 2.5 and Gemini 3+/Helium', () => {
    expect(thinkingConfig({ model: 'gemini-2.5-flash', thinking: true, reasoningEffort: ' OFF ' })).toEqual({
      includeThoughts: false,
      thinkingBudget: 0,
    });
    expect(thinkingConfig({ model: 'gemini-2.5-pro', thinking: true, reasoningEffort: 'NONE' })).toEqual({
      includeThoughts: false,
      thinkingBudget: 128,
    });
    expect(thinkingConfig({ model: 'gemini-4-helium', thinking: true, reasoningEffort: ' OFF ' })).toEqual({
      includeThoughts: false,
      thinkingLevel: 'minimal',
    });
    expect(thinkingConfig({ model: 'gemini-4-helium', thinking: true, reasoningEffort: 'MAX' })).toEqual({
      includeThoughts: true,
      thinkingLevel: 'xhigh',
    });
  });
});
