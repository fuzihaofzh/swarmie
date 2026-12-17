export interface WSMessage {
  type: string;
  [key: string]: unknown;
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown): v is string => typeof v === 'string';
const number = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const optional = (v: unknown, check: (v: unknown) => boolean) => v === undefined || check(v);
const boolean = (v: unknown) => typeof v === 'boolean';
const strings = (v: unknown) => Array.isArray(v) && v.every(string);
// The binary terminal protocol stores the UTF-8 id length in one byte.
const sessionId = (v: unknown) => string(v) && v.length > 0 && Buffer.byteLength(v) <= 255;
const status = (v: unknown) => string(v) && ['starting', 'running', 'thinking', 'tool_executing', 'waiting_input', 'idle', 'done', 'completed', 'error'].includes(v);

function validEvent(event: unknown): boolean {
  if (!object(event) || !sessionId(event.sessionId) || !number(event.timestamp) || !object(event.data)) return false;
  const d = event.data;
  switch (event.type) {
    case 'raw:output': return string(d.data);
    case 'status:change': return status(d.from) && status(d.to);
    case 'session:start': return string(d.tool) && strings(d.command) && string(d.cwd);
    case 'session:end': return (d.exitCode === null || number(d.exitCode)) && (d.signal === null || string(d.signal));
    case 'cwd:change': return string(d.cwd) && optional(d.hostname, string);
    case 'tool:detect': return string(d.tool) && string(d.displayName);
    case 'assistant:message': return string(d.text) && optional(d.model, string);
    case 'assistant:message:delta': return string(d.delta);
    case 'user:input': return string(d.text);
    case 'error': return string(d.message) && optional(d.code, string);
    case 'tool:use': return string(d.toolId) && string(d.toolName) && object(d.input);
    case 'tool:result': return string(d.toolId) && string(d.toolName) && string(d.output) && optional(d.isError, boolean);
    case 'metadata': return optional(d.model, string)
      && ['costUsd', 'durationMs', 'inputTokens', 'outputTokens'].every((key) => optional(d[key], number));
    case 'agent:state': return string(d.agent) && string(d.state) && ['unknown', 'idle', 'working', 'blocked'].includes(d.state)
      && string(d.source) && optional(d.ruleId, string) && optional(d.manifestVersion, number)
      && ['visibleIdle', 'visibleWorking', 'visibleBlocker', 'automationSafe'].every((key) => optional(d[key], boolean));
    case 'automation:action': return d.action === 'press_enter' && d.policy === 'verified_prompt'
      && string(d.ruleId) && (d.key === 'cr' || d.key === 'lf') && number(d.attempt);
    default: return false;
  }
}

/** Validate before any coercion, mutation, or forwarding to an adapter. */
export function isWSMessage(value: unknown): value is WSMessage {
  if (!object(value) || !string(value.type)) return false;
  const m = value;
  if (m.type === 'ping' || m.type === 'subscribe:all') return true;
  if (m.type === 'event') return validEvent(m.event);
  if (m.type === 'set:tabOrder') return Array.isArray(m.ids) && m.ids.length >= 2
    && m.ids.every(sessionId) && new Set(m.ids).size === m.ids.length;
  if (m.type === 'set:autoCompactMinutes') return number(m.minutes);
  if (!sessionId(m.sessionId)) return false;
  switch (m.type) {
    case 'register': {
      const info = m.adapterInfo;
      return string(m.name) && m.name.length > 0 && m.name.length <= 1024
        && object(info) && ['name', 'displayName', 'icon', 'command'].every((key) => string(info[key]))
        && boolean(info.supportsStructured) && optional(m.cwd, string) && optional(m.hostname, string);
    }
    case 'subscribe': return optional(m.fromOffset, number);
    case 'history:load': return number(m.fromOffset) && (m.toOffset === null || optional(m.toOffset, number));
    case 'input': return string(m.data);
    case 'resize':
    case 'cli:size': return number(m.cols) && Number.isInteger(m.cols) && m.cols >= 2 && m.cols <= 1000
      && number(m.rows) && Number.isInteger(m.rows) && m.rows >= 1 && m.rows <= 1000;
    case 'set:autoApprove':
    case 'set:autoCompact': return boolean(m.value);
    case 'set:repeat': return optional(m.enabled, boolean) && optional(m.command, string)
      && optional(m.intervalSeconds, number) && optional(m.clear, boolean);
    case 'set:tags': return strings(m.tags);
    case 'clipboard:image': return string(m.mimeType) && string(m.data);
    case 'unsubscribe':
    case 'unregister':
    case 'redraw':
    case 'mark:seen':
    case 'claim:size': return true;
    default: return false;
  }
}
