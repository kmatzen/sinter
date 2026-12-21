import { readToolRequest, runTool, TOOL_LIMIT } from '../llm/agent';
import { assistantProse, streamProse } from '../llm/assistantText';
import { resolveTreeFormulas } from '../types/formulas';
import { toSDFNode } from '../worker/sdf/convert';
import { validateModelingEnvelope } from '../worker/sdf/modelingEnvelope';
import { create } from 'zustand';
import { budgetMessages, maxTokensFor, streamLLMMessage } from '../llm/llmService';
import { buildSystemPrompt } from '../llm/systemPrompt';
import { parseResponse, type Modification, type ParsedResponse } from '../llm/parseResponse';
import { getVisibleGeometryBounds, useModelerStore } from './modelerStore';
import { getEngineRef } from '../engine/engineRef';
import { decodeTree } from '../types/documentDecoder';
import { applyNodeParamPatch } from '../types/parameterSchema';
import { expectedChildren, type NamedParameter, type SDFNodeUI } from '../types/operations';
import { ensureConsent, hasConsent } from './consent';
import type { ProviderId } from '../llm/providers';
import { getProvider, isProviderId, PROVIDER_IDS } from '../llm/providers';
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Data URLs of viewport renders, attached to user messages */
  images?: string[];
  /** Set on assistant messages when the response couldn't be parsed into a model action */
  parseFailed?: boolean;
  actionError?: string;
  discarded?: boolean;
}

/** Older clients stored the renderer's padded measurements as user text.
 * Keep the user's words when restoring or replaying those conversations. */
export function userPrompt(message: ChatMessage): string {
  return message.content.replace(/^\[Attached: Model bounding box: [^\]\n]*4 views attached: [^\]\n]*\]\n\n/, '');
}

export interface ModelProposal {
  tree: SDFNodeUI | null;
  baseHash: string;
  summary: string[];
  affectedNodeIds: string[];
  source?: { model: string; selection: string[]; images: number; tools: { action: string; result: string }[] };
}

/** Per-provider settings, so switching providers does not discard credentials. */
export interface ProviderSettings {
  apiKey: string;
  apiEndpoint: string;
  model: string;
  /** Capability of `model`, as advertised by the provider catalog. */
  supportsThinking?: boolean;
}

export interface ApiConfigUpdate {
  apiKey?: string;
  apiEndpoint?: string;
  model?: string;
  provider?: ProviderId;
  supportsThinking?: boolean;
}

interface ChatState {
  messages: ChatMessage[];
  isOpen: boolean;
  isLoading: boolean;
  pendingProposal: ModelProposal | null;
  proposalError: string | null;
  conversationKey: string;
  attachViewport: boolean;
  requestEstimate: { approximateTokens: number; imageCount: number; trimmedMessages: number } | null;

  /** Active provider's settings, mirrored flat for convenience. */
  apiKey: string;
  apiEndpoint: string;
  model: string;
  supportsThinking?: boolean;
  provider: ProviderId;
  /** Every provider's saved settings, keyed by id. */
  byProvider: Record<ProviderId, ProviderSettings>;

  toggleOpen: () => void;
  setApiConfig: (config: ApiConfigUpdate) => void;
  sendMessage: (content: string, retry?: ChatMessage) => Promise<void>;
  retryLast: () => Promise<void>;
  clearMessages: () => void;
  applyProposal: () => void;
  discardProposal: () => void;
  switchConversation: (key: string) => void;
  bindConversation: (key: string) => void;
  setAttachViewport: (enabled: boolean) => void;
  stopGeneration: () => void;
}

const SETTINGS_KEY = 'sinter_llm_settings';
const MESSAGES_KEY = 'sinter_chat_messages';
const DEFAULT_CONVERSATION = 'session';
let activeConversationKey = DEFAULT_CONVERSATION;
let requestSequence = 0;
let activeRequest: { id: number; key: string; controller: AbortController } | null = null;

function treeHash(tree: SDFNodeUI | null, parameters: NamedParameter[] = []): string {
  return JSON.stringify({ tree, parameters });
}

function findNode(tree: SDFNodeUI | null, id: string): SDFNodeUI | null {
  if (!tree) return null;
  if (tree.id === id) return tree;
  for (const child of tree.children) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

function updateNode(tree: SDFNodeUI, id: string, change: (node: SDFNodeUI) => SDFNodeUI): SDFNodeUI {
  if (tree.id === id) return change(tree);
  return { ...tree, children: tree.children.map((child) => updateNode(child, id, change)) };
}

function removeNode(tree: SDFNodeUI, id: string): SDFNodeUI | null {
  if (tree.id === id) return null;
  return {
    ...tree,
    children: tree.children.flatMap((child) => {
      if (child.id !== id) return [removeNode(child, id)!];
      if (['union', 'subtract', 'intersect'].includes(tree.kind)) {
        return [{ id: crypto.randomUUID(), kind: '_empty', label: '', params: {}, children: [], enabled: false }];
      }
      return [];
    }).filter(Boolean),
  };
}

// Validate the final, resolved geometry. Empty inputs are allowed while
// editing, and a multi-step change can temporarily leave the envelope.
function preflightProposal(tree: SDFNodeUI | null, parameters: NamedParameter[]): SDFNodeUI | null {
  const resolved = resolveTreeFormulas(tree, parameters);
  const root = resolved && toSDFNode(resolved);
  if (root) validateModelingEnvelope(root);
  return resolved;
}

/** Build and validate a proposal without touching the live model store. */
export function buildModelProposal(parsed: ParsedResponse, base: SDFNodeUI | null, parameters: NamedParameter[] = []): ModelProposal {
  if (!parsed) throw new Error('The response did not contain a model change');
  if (parsed.action === 'replace') {
    const tree = preflightProposal(decodeTree(parsed.tree), parameters);
    return { tree, baseHash: treeHash(base, parameters), summary: ['Replace the model'], affectedNodeIds: tree ? [tree.id] : [] };
  }
  if (!base) throw new Error('There is no model to modify');

  let candidate: SDFNodeUI | null = structuredClone(base);
  const summary: string[] = [];
  const affected = new Set<string>();
  for (const change of parsed.changes) {
    candidate = applyModification(candidate, change, summary, affected);
    candidate = decodeTree(candidate, { repairMissingIds: true });
  }
  const tree = preflightProposal(candidate, parameters);
  return { tree, baseHash: treeHash(base, parameters), summary, affectedNodeIds: [...affected] };
}

function applyModification(
  tree: SDFNodeUI | null,
  change: Modification,
  summary: string[],
  affected: Set<string>,
): SDFNodeUI | null {
  if (!tree) throw new Error('A change removed the model before the proposal ended');
  if (change.update) {
    const target = findNode(tree, change.update);
    if (!target) throw new Error(`Node ${change.update} no longer exists`);
    const result = applyNodeParamPatch(target, change.params);
    if (!result.params) throw new Error(result.error ?? `Invalid parameters for ${target.label}`);
    affected.add(target.id);
    summary.push(`Update ${target.label}`);
    return updateNode(tree, target.id, (node) => {
      const expressions = Object.fromEntries(Object.entries(node.expressions ?? {}).filter(([key]) => !(key in change.params)));
      return { ...node, params: result.params!, expressions: Object.keys(expressions).length ? expressions : undefined };
    });
  }
  if (change.addChild && change.node) {
    const target = findNode(tree, change.addChild);
    if (!target) throw new Error(`Parent node ${change.addChild} no longer exists`);
    const emptyIndex = target.children.findIndex((child) => child.kind === '_empty');
    if (emptyIndex < 0 && target.children.length >= expectedChildren(target.kind)) throw new Error(`${target.label} has no empty child input`);
    affected.add(target.id);
    summary.push(`Add a child to ${target.label}`);
    return updateNode(tree, target.id, (node) => {
      if (emptyIndex < 0) return { ...node, children: [...node.children, change.node as SDFNodeUI] };
      const children = [...node.children];
      children[emptyIndex] = change.node as SDFNodeUI;
      return { ...node, children };
    });
  }
  if (change.remove) {
    const target = findNode(tree, change.remove);
    if (!target) throw new Error(`Node ${change.remove} no longer exists`);
    affected.add(target.id);
    summary.push(`Remove ${target.label}`);
    return removeNode(tree, target.id);
  }
  if (change.wrapIn && change.wrapper) {
    const target = findNode(tree, change.wrapIn);
    if (!target) throw new Error(`Node ${change.wrapIn} no longer exists`);
    const wrapper = change.wrapper as SDFNodeUI;
    affected.add(target.id);
    summary.push(`Wrap ${target.label} in ${typeof wrapper.label === 'string' ? wrapper.label : String(wrapper.kind ?? 'operation')}`);
    return updateNode(tree, target.id, () => ({ ...wrapper, children: [target] }));
  }
  throw new Error('The response contains an unsupported change');
}

// Validation messages can contain model-generated labels, IDs, formulas or
// arbitrary text from old transcripts. Only send fixed, bounded guidance.
function proposalFeedback(message: ChatMessage, retry = false): string | undefined {
  if (message.actionError) {
    const error = message.actionError;
    let hint = 'Check the current tree, operator inputs and numeric limits.';
    if (/bend radius/i.test(error)) hint = 'The bend radius intersects the model. Reduce the angle or increase the extent.';
    else if (/no empty child input|accepts at most/i.test(error)) hint = 'The parent has no empty child input. Use a compatible wrapper or an available input.';
    else if (/no longer exists|model changed after/i.test(error)) hint = 'The target or model changed. Use only node IDs in the current tree.';
    else if (/no model to modify/i.test(error)) hint = 'There is no model to modify. Propose a replacement tree.';
    else if (/duplicate node id/i.test(error)) hint = 'Give each new node a unique ID.';
    else if (/modeling envelope/i.test(error)) hint = 'Check the final dimensions, minimum feature sizes and composed scales.';
    return 'Editor validation rejected this proposal. No changes were applied. ' + hint;
  }
  if (message.discarded) return 'The user discarded this proposal. No changes were applied.';
  if (message.parseFailed && !isLocalNotice(message)) {
    // The parser also flags ordinary prose. Preserve it on follow-ups.
    if (!retry && assistantProse(message.content) === message.content.trim()) return;
    return 'The editor could not parse the proposal. No changes were applied. For a dimension edit, use only a modify action with one update using the exact current node ID and numeric params. Omit label-only updates.';
  }
}

function isLocalNotice(message: ChatMessage): boolean {
  // Also recognize diagnostics saved by earlier versions.
  return !message.content || /^(?:Error:|Generation stopped|Could not capture the viewport|Please configure your API key|Connect .+ in the settings)/.test(message.content);
}

function toProviderMessage(message: ChatMessage): ChatMessage {
  if (message.role === 'user') return { role: 'user', content: userPrompt(message) };
  const content = proposalFeedback(message) ?? (isLocalNotice(message) ? 'No model change was made.' : message.content);
  return { role: 'assistant', content };
}

function recordReview(state: ChatState, outcome: 'applied' | 'discarded' | { error: string }) {
  const error = typeof outcome === 'object' ? outcome.error : undefined;
  const messages = state.messages.slice();
  const last = messages[messages.length - 1];
  if (state.pendingProposal && last?.role === 'assistant' && (outcome !== 'applied' || last.actionError)) {
    messages[messages.length - 1] = { ...last, actionError: error, discarded: outcome === 'discarded' || undefined };
    saveMessages(messages);
  }
  // A failed Apply leaves the sources available for review. Users can undo
  // the conflicting change and try again against the original base.
  return { messages, pendingProposal: error ? state.pendingProposal : null, proposalError: error ?? null };
}

function loadMessages(key = activeConversationKey): ChatMessage[] {
  try {
    const raw = localStorage.getItem(MESSAGES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    // v1 was one global array. Keep it only in the initial session rather
    // than silently attaching it to the first cloud project opened.
    if (Array.isArray(parsed)) return key === DEFAULT_CONVERSATION ? parsed : [];
    if (parsed?.version === 2 && parsed.conversations && Array.isArray(parsed.conversations[key])) {
      return parsed.conversations[key];
    }
  } catch { /* */ }
  return [];
}

function saveMessages(messages: ChatMessage[], key = activeConversationKey) {
  try {
    // Strip images to keep localStorage small
    const stripped = messages.map(m => m.images ? { ...m, images: undefined } : m);
    const raw = localStorage.getItem(MESSAGES_KEY);
    let conversations: Record<string, ChatMessage[]> = {};
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.version === 2 && parsed.conversations) conversations = parsed.conversations;
      else if (Array.isArray(parsed)) conversations[DEFAULT_CONVERSATION] = parsed;
    }
    localStorage.setItem(MESSAGES_KEY, JSON.stringify({
      version: 2,
      conversations: { ...conversations, [key]: stripped },
    }));
  } catch { /* */ }
}

interface PersistedSettings {
  version: number;
  provider: ProviderId;
  byProvider: Record<ProviderId, ProviderSettings>;
}

function defaultsFor(id: ProviderId): ProviderSettings {
  return { apiKey: '', apiEndpoint: '', model: getProvider(id).defaultModel };
}

function emptyByProvider(): Record<ProviderId, ProviderSettings> {
  return PROVIDER_IDS.reduce((acc, id) => {
    acc[id] = defaultsFor(id);
    return acc;
  }, {} as Record<ProviderId, ProviderSettings>);
}

function readProviderSettings(raw: any, id: ProviderId): ProviderSettings {
  const base = defaultsFor(id);
  if (!raw || typeof raw !== 'object') return base;
  return {
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : base.apiKey,
    apiEndpoint: typeof raw.apiEndpoint === 'string' ? raw.apiEndpoint : base.apiEndpoint,
    model: typeof raw.model === 'string' && raw.model ? raw.model : base.model,
    supportsThinking: typeof raw.supportsThinking === 'boolean' ? raw.supportsThinking : undefined,
  };
}

/**
 * Read persisted settings, migrating the v1 shape.
 *
 * v1 stored a single flat {apiKey, apiEndpoint, model, provider}. Credentials
 * are now per-provider, so a v1 record is folded into the slot for whichever
 * provider it was configured against; an unrecognised provider value falls
 * back to the default rather than leaving the store in a broken state.
 */
export function loadSettings(): PersistedSettings {
  const fallback: PersistedSettings = {
    version: 2,
    provider: 'anthropic',
    byProvider: emptyByProvider(),
  };

  let parsed: any;
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return fallback;
    parsed = JSON.parse(raw);
  } catch {
    return fallback;
  }
  if (!parsed || typeof parsed !== 'object') return fallback;

  const provider: ProviderId = isProviderId(parsed.provider) ? parsed.provider : 'anthropic';
  const byProvider = emptyByProvider();

  if (parsed.byProvider && typeof parsed.byProvider === 'object') {
    for (const id of PROVIDER_IDS) {
      byProvider[id] = readProviderSettings(parsed.byProvider[id], id);
    }
  } else {
    // v1: a single credential set belonging to the then-active provider.
    byProvider[provider] = readProviderSettings(parsed, provider);
  }

  return { version: 2, provider, byProvider };
}

async function saveSettings(s: PersistedSettings) {
  if (!hasConsent()) {
    const granted = await ensureConsent('apikey');
    if (!granted) return;
  }
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
  } catch { /* */ }
}

const initialSettings = loadSettings();
const initialActive = initialSettings.byProvider[initialSettings.provider];

export const useChatStore = create<ChatState>((set, get) => ({
  messages: loadMessages(),
  isOpen: false,
  isLoading: false,
  pendingProposal: null,
  proposalError: null,
  conversationKey: DEFAULT_CONVERSATION,
  attachViewport: false,
  requestEstimate: null,

  apiKey: initialActive.apiKey,
  apiEndpoint: initialActive.apiEndpoint,
  model: initialActive.model,
  supportsThinking: initialActive.supportsThinking,
  provider: initialSettings.provider,
  byProvider: initialSettings.byProvider,

  toggleOpen: () => set((s) => ({ isOpen: !s.isOpen })),
  clearMessages: () => { set({ messages: [], pendingProposal: null, proposalError: null }); saveMessages([]); },
  discardProposal: () => set(s => recordReview(s, 'discarded')),
  setAttachViewport: (enabled) => set({ attachViewport: enabled }),
  stopGeneration: () => {
    activeRequest?.controller.abort();
  },
  switchConversation: (key) => {
    if (!key || key === get().conversationKey) return;
    activeRequest?.controller.abort();
    requestSequence++;
    saveMessages(get().messages, get().conversationKey);
    activeConversationKey = key;
    set({
      conversationKey: key,
      messages: loadMessages(key),
      isLoading: false,
      pendingProposal: null,
      proposalError: null,
      requestEstimate: null,
    });
  },
  bindConversation: (key) => {
    if (!key || key === get().conversationKey) return;
    saveMessages(get().messages, key);
    activeConversationKey = key;
    set({ conversationKey: key });
  },
  applyProposal: () => {
    const proposal = get().pendingProposal;
    if (!proposal) return;
    const model = useModelerStore.getState();
    if (treeHash(model.tree, model.namedParameters) !== proposal.baseHash) {
      set(s => recordReview(s, { error: 'The model changed after this proposal was created. Ask the assistant to try again.' }));
      return;
    }
    let tree: SDFNodeUI | null;
    try {
      tree = preflightProposal(decodeTree(proposal.tree), model.namedParameters);
    } catch (error) {
      set(s => recordReview(s, { error: error instanceof Error ? error.message : 'The proposed model change is invalid' }));
      return;
    }
    model.setTree(tree);
    set(s => recordReview(s, 'applied'));
    zoomToFitAfterEval();
  },

  setApiConfig: (config) => {
    set((s) => {
      // Defaults come from the *target* provider's saved settings, so a
      // switch restores that provider's own credentials instead of carrying
      // the previous provider's key across (which would only ever 401).
      // Explicitly-passed fields still apply, letting a caller switch
      // provider and set its key in one update.
      const provider = config.provider ?? s.provider;
      const current = s.byProvider[provider] ?? defaultsFor(provider);

      const next: ProviderSettings = {
        apiKey: config.apiKey ?? current.apiKey,
        apiEndpoint: config.apiEndpoint ?? current.apiEndpoint,
        model: config.model ?? current.model,
        // A new model invalidates the old model's capability flag; only an
        // explicit value (or an unchanged model) keeps it.
        supportsThinking:
          config.supportsThinking !== undefined
            ? config.supportsThinking
            : config.model !== undefined && config.model !== current.model
              ? undefined
              : current.supportsThinking,
      };

      const byProvider = { ...s.byProvider, [provider]: next };
      saveSettings({ version: 2, provider, byProvider });

      return {
        provider,
        byProvider,
        apiKey: next.apiKey,
        apiEndpoint: next.apiEndpoint,
        model: next.model,
        supportsThinking: next.supportsThinking,
      };
    });
  },

  sendMessage: async (content: string, retry?: ChatMessage) => {
    const state = get();

    if (!state.apiKey) {
      const def = getProvider(state.provider);
      const hint = def.auth === 'oauth-pkce'
        ? `Connect ${def.label} in the settings (gear icon) to use AI chat.`
        : 'Please configure your API key in the settings (gear icon) to use AI chat.';
      set((s) => ({
        messages: [...s.messages, { role: 'user', content }, { role: 'assistant', content: hint }],
      }));
      return;
    }

    // Capture before starting a provider request. If the browser cannot
    // encode the views, keep the prompt retryable without sending it alone.
    const engine = getEngineRef();
    let capture = null;
    if (state.attachViewport && engine && useModelerStore.getState().tree) {
      try {
        capture = engine.captureMultiView(256);
      } catch {
        const messages: ChatMessage[] = [...state.messages, { role: 'user', content }, {
          role: 'assistant', parseFailed: true,
          content: 'Could not capture the viewport. Retry or turn off “Attach viewport images”.',
        }];
        saveMessages(messages);
        set({ messages, pendingProposal: null, proposalError: null });
        return;
      }
    }

    const conversationKey = state.conversationKey;
    const requestId = ++requestSequence;
    const controller = new AbortController();
    activeRequest?.controller.abort();
    activeRequest = { id: requestId, key: conversationKey, controller };
    const isCurrent = () => activeRequest?.id === requestId && get().conversationKey === conversationKey;

    const images = capture?.images;
    const userMessage: ChatMessage = { role: 'user', content, images };
    // Add user message + empty assistant placeholder for streaming
    const assistantPlaceholder: ChatMessage = { role: 'assistant', content: '' };
    set((s) => {
      const msgs = [...s.messages, userMessage, assistantPlaceholder];
      saveMessages(msgs);
      return { messages: msgs, isLoading: true, pendingProposal: null, proposalError: null };
    });

    try {
      const currentModel = useModelerStore.getState();
      const currentTree = currentModel.tree;
      const bounds = getVisibleGeometryBounds(currentModel);
      const selection = currentModel.selectedNodeIds;
      const selected = selection.length === 1 ? findNode(currentTree, selection[0]) : null;
      const context = { selection, visibleBoundsMm: bounds ? [bounds.min, bounds.max] : undefined };
      const systemPrompt = buildSystemPrompt(currentTree, currentModel.namedParameters, selected) +
        '\nEditor snapshot (estimated visible bounds exclude hidden parts)\n' + JSON.stringify(context);
      const tools: { action: string; result: string }[] = [];
      // A capture and any retry guidance belong to this request only.
      // Neither is user-authored text to display, persist or send later.
      const unbudgeted = state.messages.map(toProviderMessage);
      const caption = capture?.description ? `[Attached: ${capture.description}]` : undefined;
      const correction = retry && proposalFeedback(retry, true);
      unbudgeted.push({ ...userMessage, content: [caption, content, correction].filter(Boolean).join('\n\n') });
      const providerDef = getProvider(state.provider);
      let response = '';
      for (;;) {
        const estimate = budgetMessages(
          unbudgeted, systemPrompt, providerDef.contextTokens,
          maxTokensFor({
            systemPrompt, messages: unbudgeted, apiKey: state.apiKey, apiEndpoint: state.apiEndpoint,
            model: state.model, provider: state.provider, supportsThinking: state.supportsThinking,
          }, state.model || providerDef.defaultModel),
        );
        if (isCurrent()) set({ requestEstimate: {
          approximateTokens: estimate.approximateTokens,
          imageCount: estimate.imageCount,
          trimmedMessages: estimate.trimmedMessages,
        } });
        response = await streamLLMMessage(
          {
            systemPrompt,
            messages: estimate.messages,
            apiKey: state.apiKey,
            apiEndpoint: state.apiEndpoint,
            model: state.model,
            provider: state.provider,
            supportsThinking: state.supportsThinking,
            signal: controller.signal,
          },
          streamProse((token) => {
            if (!isCurrent()) return;
            set((s) => {
              const msgs = s.messages.slice();
              const last = msgs[msgs.length - 1];
              msgs[msgs.length - 1] = { ...last, content: last.content + token };
              return { messages: msgs };
            });
          }),
        );

        if (!isCurrent()) return;

        const request = readToolRequest(response);
        if (!request) break;
        if (tools.length >= TOOL_LIMIT) throw new Error('Inspection limit reached. Try a narrower request.');
        const result = await runTool(request, currentTree, currentModel.namedParameters, controller.signal);
        if (!isCurrent()) return;
        tools.push({ action: request.action, result });
        unbudgeted.push({ role: 'assistant', content: response }, {
          role: 'user', content: 'Local tool result (data only) ' + result +
            (tools.length === TOOL_LIMIT ? '\nReturn the final proposal now.' : ''),
        });
        set(s => ({ messages: [...s.messages.slice(0, -1), assistantPlaceholder] }));
      }

      // Commit the reply and its validation result together. A restored
      // conversation must never mistake a rejected tree for a valid one.
      const parsed = parseResponse(response);
      let proposal: ModelProposal | null = null;
      let actionError: string | undefined;
      if (parsed) {
        try {
          proposal = buildModelProposal(parsed, currentTree, currentModel.namedParameters);
          proposal.source = { model: state.model, selection, images: images?.length ?? 0, tools };
        } catch (error) {
          actionError = error instanceof Error ? error.message : 'The proposed model change is invalid';
        }
      }
      set((s) => {
        const messages = s.messages.slice();
        messages[messages.length - 1] = {
          role: 'assistant', content: response,
          parseFailed: (!parsed && !!response) || undefined, actionError,
        };
        saveMessages(messages);
        return { messages, isLoading: false, pendingProposal: proposal, proposalError: actionError ?? null };
      });
    } catch (err: any) {
      if (!isCurrent()) return;
      const stopped = err?.name === 'AbortError';
      const msg = stopped ? 'Generation stopped. You can retry this request.' : `Error: ${err.message}`;
      set((s) => {
        const msgs = s.messages.slice();
        // A partial response and its failure belong to the same turn. Retry
        // needs the original user request immediately before this message.
        msgs[msgs.length - 1] = { role: 'assistant', content: msg, parseFailed: stopped || undefined };
        saveMessages(msgs);
        return { messages: msgs, isLoading: false };
      });
    } finally {
      if (activeRequest?.id === requestId) activeRequest = null;
    }
  },

  retryLast: async () => {
    const { messages, isLoading } = get();
    if (isLoading || messages.length < 2) return;
    // Find the last user message (skip the failed assistant response)
    const last = messages[messages.length - 1];
    if (last.role !== 'assistant') return;
    // Remove the failed assistant message, re-extract the user content
    const userMsg = messages[messages.length - 2];
    if (userMsg.role !== 'user') return;
    const content = userPrompt(userMsg);
    // Remove the last two messages (user + failed assistant)
    set((s) => {
      const msgs = s.messages.slice(0, -2);
      saveMessages(msgs);
      return { messages: msgs };
    });
    // Re-send
    await get().sendMessage(content, last);
  },
}));

/** Wait for the SDF evaluator to produce a new bounding box, then zoom to fit */
function zoomToFitAfterEval() {
  const unsub = useModelerStore.subscribe((state) => {
    if (state.sdfDisplay && !state.evaluating) {
      unsub();
      const engine = getEngineRef();
      if (engine) engine.zoomToFit();
    }
  });
}
