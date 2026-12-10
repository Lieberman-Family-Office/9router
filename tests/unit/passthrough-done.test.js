import { describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/usageDb.js', () => ({ trackPendingRequest: vi.fn(), appendRequestLog: vi.fn(async () => {}), saveRequestDetail: vi.fn(async () => {}) }));
vi.mock('../../open-sse/utils/usageTracking.js', () => ({ extractUsage: () => null, mergeUsage: () => null, hasValidUsage: () => false, estimateUsage: () => null, logUsage: vi.fn(), addBufferToUsage: value => value, filterUsageForFormat: value => value, COLORS: {} }));
import { createPassthroughStreamWithLogger, createSSEStream } from '../../open-sse/utils/stream.js';
import { FORMATS } from '../../open-sse/translator/formats.js';
import { initTranslators } from '../../open-sse/translator/index.js';

import { handleStreamingResponse } from '../../open-sse/handlers/chatCore/streamingHandler.js';
import { createStreamController } from '../../open-sse/utils/streamHandler.js';
import { cloakClaudeTools } from '../../open-sse/utils/claudeCloaking.js';

it.each([true, false])('restores only mapped native Messages tools (terminated event: %s)', async terminated => {
  const wait = { type: 'wait_20261101', name: 'wait' };
  const { body, toolNameMap } = cloakClaudeTools({ tools: [{ name: 'session_wait', input_schema: { type: 'object' } }, wait] });
  expect(body.tools[1]).toEqual(wait);
  expect(body.tools[0].name).toBe('session_wait_ide');
  const names = ['unknown_ide', wait.name, body.tools[0].name];
  const events = names.map((name, index) => ({ type: 'content_block_start', index, content_block: {
    type: index === 1 ? 'server_tool_use' : 'tool_use', id: `use_${index}`, name, input: {},
  } }));
  const wire = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}`).join('\n\n') + (terminated ? '\n\n' : '');
  const { response } = await handleStreamingResponse({
    providerResponse: new Response(wire, { headers: { 'content-type': 'text/event-stream' } }),
    provider: 'claude', sourceFormat: FORMATS.CLAUDE, targetFormat: FORMATS.CLAUDE,
    body, toolNameMap, stream: true, streamController: createStreamController(), requestStartTime: Date.now(),
  });
  const expected = wire.replace('"name":"session_wait_ide"', '"name":"session_wait"');
  expect(await response.text()).toContain(expected);
});

async function stream(chunks) {
  const input = new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk)); controller.close(); } });
  return new Response(input.pipeThrough(createPassthroughStreamWithLogger('fixture'))).text();
}

describe('native Responses passthrough terminal framing', () => {
  for (const tail of ['data: [DONE]\n\n', 'data:[DONE]\n\n', 'data: [DONE]']) {
    it(`preserves one upstream terminal sentinel for ${JSON.stringify(tail)}`, async () => {
      const completed = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
      const output = await stream([completed, tail.slice(0, 5), tail.slice(5)]);
      expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
      expect(output).toContain('"type":"response.completed"');
    });
  }
  it.each([false, true])('emits one terminal sentinel after Responses to Chat translation (upstream sentinel=%s)', async upstreamDone => {
    await initTranslators();
    const completed = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":1,"output_tokens":1}}}\n\n';
    const input = new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(completed + (upstreamDone ? 'data: [DONE]\n\n' : '')));
      controller.close();
    } });
    const output = await new Response(input.pipeThrough(createSSEStream({ targetFormat: FORMATS.OPENAI_RESPONSES, sourceFormat: FORMATS.OPENAI }))).text();
    expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
  });

  it('adds one missing terminal sentinel', async () => {
    const output = await stream(['data: {"type":"response.completed","response":{"status":"completed"}}\n\n']);
    expect(output.match(/data: \[DONE\]/g)).toHaveLength(1);
  });
});
