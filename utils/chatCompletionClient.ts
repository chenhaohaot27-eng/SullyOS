import { fitRequest, requestLimits, type RequestLimits } from './requestBudget';
import { tokenmarketTurns } from './tokenmarketSignatureRecovery';
import { finalizeReply, frameReplyMessages, ReplyBoundaryError } from './replyBoundary';
import { bindPeek } from './peekDiagnostics';
import type { APIConfig } from '../types';
import { getApiCallAmbientContext, recordApiCall, type ApiCallMeta } from './apiCallLog';
import { normalizeApiBaseUrl, normalizeChatApiFormat } from './apiConfigNormalize';
import { getGeminiProviderState, requestGeminiNativeChat } from './geminiNativeChat';
import { safeFetchJson, type StreamHooks } from './safeApi';
import { assertCompletionDelivered, completionOutcome } from './completionOutcome';

export interface ChatCompletionOptions {
  limits?: RequestLimits;
  signal?: AbortSignal;
  streamHooks?: StreamHooks;
  /** 仅供单元测试或受控运行环境注入；产品路径默认使用 global fetch。 */
  fetchImpl?: typeof fetch;
  maxRetries?: number;
  timeoutMs?: number;
  meta?: ApiCallMeta;
  /** Internal correlation only; never sent as a provider request-body field. */
  requestId?: string;
}

export type ChatCompletionApiConfig = Pick<APIConfig, 'baseUrl' | 'apiKey' | 'model'>
  & Partial<Pick<APIConfig, 'apiFormat' | 'geminiNonStream'>>;

/**
 * 手动 ⚡ 续写时聊天历史最后一条是 assistant：OpenAI 兼容端点把它当 prefill/续写
 * 直接接受，但 Gemini Native 会拒收（HTTP 400 "Requests ending with a model turn
 * are not supported"）。这里由**调用方**（真实需要"继续模型回复"的主聊天路径）在
 * 末尾补一条合法的 user continuation——不是底层适配器静默改写，其它 apiFormat
 * 一律原样返回，现有行为零变化。
 *
 * 语义：⚡ 是一个**新的自主表达回合**，不是机械地"接着上一条复述"。允许角色自然
 * 转换话题、分享刚刚发生的事、主动执行现有可用行为——包括在存在合适视觉分享
 * 机会时自主使用 SEND_PHOTO（是否教过该动作由 system prompt 决定，这里只引导
 * "可以主动分享"，不引入模型没见过的语法）。不强制发图或做任何动作、不覆盖
 * 真正的玩家输入（该消息仅在历史以 assistant 结尾时追加）。
 */
export const GEMINI_NATIVE_CONTINUE_USER_MESSAGE = '[系统: 现在开始你的一个新的自主表达回合，不必接着上一条复述。你可以：自然地转换话题；分享你刚刚经历或正在经历的事（此刻的时间、天气、地点、日程都可以成为话题）；主动做你能做的事（包括给对方拍一张真实照片，如果你的生活中此刻有值得分享的画面）。不强制做任何动作、也不必征求对方意见，按你自己的性格决定说什么做什么；不要重复上一条已说过的内容，保持角色语气。]';

export function ensureGeminiNativeTailUserTurn<T extends { role: string; content?: unknown; tool_calls?: unknown }>(
  messages: T[],
  apiFormat?: string,
): T[] {
  if (apiFormat !== 'gemini-native' || messages.length === 0) return messages;
  let lastIndex = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== 'system') { lastIndex = i; break; }
  }
  // 没有 user/model 回合（全是 system）→ 交给适配器的空 contents 校验报错，不在这里伪造。
  if (lastIndex < 0 || messages[lastIndex].role !== 'assistant') return messages;
  // 空 assistant（无正文且无 tool_calls）在 Gemini 转换里本就不会产生 model 回合，
  // 不需要补；有正文/有 tool_calls 的才需要 user continuation。
  const hasBody = (messages[lastIndex].content != null && String(messages[lastIndex].content) !== '')
    || Array.isArray(messages[lastIndex].tool_calls);
  if (!hasBody) return messages;
  return [...messages, { role: 'user', content: GEMINI_NATIVE_CONTINUE_USER_MESSAGE } as T];
}

/**
 * 工具续跑时，Gemini message 上挂着不可枚举的原始 parts/signature 状态；对象展开会丢掉它。
 * OpenAI 路径维持原来的占位 content 形状，Gemini 路径则必须沿用原对象。
 */
export function buildAssistantToolFollowUpMessage(
  responseMessage: Record<string, any>,
  toolCalls: any[],
): Record<string, any> {
  if (getGeminiProviderState(responseMessage)) return responseMessage;
  return {
    role: 'assistant',
    content: responseMessage?.content || '(调用工具中)',
    tool_calls: toolCalls,
  };
}

export async function completeChat(
  apiConfig: ChatCompletionApiConfig,
  openAiShapedBody: Record<string, any>,
  options: ChatCompletionOptions = {},
): Promise<any> {
  let body: Record<string, any> = { ...openAiShapedBody, model: openAiShapedBody.model || apiConfig.model };
  const requestId = options.requestId || `api-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const meta = options.meta ?? getApiCallAmbientContext();
  const limits=requestLimits(apiConfig.baseUrl,String(body.model),options.limits);
  if (body.max_completion_tokens != null) delete body.max_tokens;
  if (normalizeChatApiFormat(apiConfig.apiFormat) === 'gemini-native') {
    const nativeFit=fitRequest(body,limits);
    body=nativeFit.body;
    const startedAt = Date.now();
    const data = await requestGeminiNativeChat(
      normalizeApiBaseUrl(apiConfig.baseUrl),
      apiConfig.apiKey,
      String(body.model || apiConfig.model),
      body,
      {
        signal: options.signal,
        streamHooks: body.stream === false ? undefined : options.streamHooks,
        fetchImpl: options.fetchImpl,
        source: meta.purpose,
        nonStream: apiConfig.geminiNonStream === true,
      },
    );
    recordApiCall({ requestId, url: apiConfig.baseUrl, body, ok: true, response: data, meta, durationMs: Date.now() - startedAt });
    return data;
  }

  if (!body.tools?.length && !body.functions?.length) body.messages = tokenmarketTurns({ ...apiConfig, model: body.model }, body.messages);
  const fitted = fitRequest(body,limits);
  const data = await safeFetchJson(
    `${normalizeApiBaseUrl(apiConfig.baseUrl)}/chat/completions`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiConfig.apiKey}`,
      },
      body: fitted.serialized,
      signal: options.signal,
      __sullyApiCallId: requestId,
      __lemuriaFitted: true,
    } as RequestInit,
    options.maxRetries ?? 2,
    options.timeoutMs ?? 0,
    meta,
    options.streamHooks,
  );
  return normalizeOpenAiChatResponse(data);
}

export function normalizeOpenAiChatResponse(data: any): any {
  assertCompletionDelivered(data);
  const message = data?.choices?.[0]?.message;
  finalizeReply(data);
  if (message && completionOutcome(data).kind === 'limit') delete message.tool_calls;
  return data;
}

/** A role reply may reach action parsers and durable history. Release it atomically. */
export async function completeCharacterChat(
  apiConfig: ChatCompletionApiConfig, body: Record<string, any>, options: ChatCompletionOptions = {},
): Promise<any> {
  const nonce = crypto.randomUUID();
  const { streamHooks, ...transport } = options;
  const requestId = options.requestId || `api-${nonce}`;
  const meta = options.meta ?? getApiCallAmbientContext();
  const messages = frameReplyMessages(body.messages, nonce);
  const unbind = bindPeek(body.messages, nonce, messages, apiConfig.apiKey);
  let data: any;
  const recordValidation = (replyValidation: 'passed' | 'failed') => {
    // Only merge diagnostic metadata into the existing HTTP row. An early parser
    // failure may have no response yet; leave HTTP status/ok and unknown usage unset.
    recordApiCall({
      requestId,
      url: normalizeApiBaseUrl(apiConfig.baseUrl),
      body: { model: body.model || apiConfig.model },
      meta,
      replyValidation,
      ...(replyValidation === 'failed'
        ? { errorDetail: '正文校验失败（LLM_REPLY_BOUNDARY），本轮正文与动作未释放。' } : {}),
      response: data ? {
        model: typeof data.model === 'string' ? data.model : undefined,
        usage: data.usage,
        choices: [{ finish_reason: completionOutcome(data).reason }],
      } : undefined,
    });
  };
  try {
    data = await completeChat(apiConfig, { ...body, messages }, { ...transport, requestId, meta });
    finalizeReply(data, nonce);
  } catch (error) {
    if (error instanceof ReplyBoundaryError) recordValidation('failed');
    throw error;
  } finally {
    unbind?.();
  }
  recordValidation('passed');
  const content = data.choices[0].message.content;
  if (body.stream && content) streamHooks?.onDelta?.(content, content);
  return data;
}
