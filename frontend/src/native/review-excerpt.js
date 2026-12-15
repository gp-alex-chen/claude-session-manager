function truncateUtf8(text, limit) {
  if (Buffer.byteLength(text, 'utf8') <= limit) return { text, truncated: false };
  let bytes = 0;
  let bounded = '';
  for (const char of text) {
    bytes += Buffer.byteLength(char, 'utf8');
    if (bytes > limit) break;
    bounded += char;
  }
  return { text: bounded, truncated: true };
}

function extractPlainText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

export function latestAssistantExcerpt(messages, limit = 32 * 1024) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (item.type !== 'assistant' || item.parent_tool_use_id || item.parent_agent_id || item.message?.stop_reason === 'tool_use') continue;
    const content = item.message?.content;
    if (Array.isArray(content) && content.some(part => part.type === 'tool_use')) continue;
    const text = extractPlainText(content);
    if (!text.trim()) continue;
    const bounded = truncateUtf8(text, limit);
    return { text: bounded.text, sourceId: item.uuid, source: 'Claude 最近回复', truncated: bounded.truncated };
  }
  throw new Error('原生会话尚无可读取的回复');
}

export function exportConversationMessages(messages, maxBytes = 512 * 1024, maxMessageBytes = 32 * 1024) {
  const list = Array.isArray(messages) ? messages : [];
  const extracted = [];
  let truncated = false;
  for (const item of list) {
    if (!item || (item.type !== 'user' && item.type !== 'assistant')) continue;
    if (item.parent_tool_use_id || item.parent_agent_id || item.isMeta || item.isSidechain) continue;
    const raw = extractPlainText(item.message?.content).trim();
    if (!raw) continue;
    const bounded = truncateUtf8(raw, maxMessageBytes);
    if (bounded.truncated) truncated = true;
    const text = bounded.text.trim();
    if (!text) continue;
    extracted.push({ role: item.type, text, bytes: Buffer.byteLength(text, 'utf8') });
  }
  if (!extracted.length) {
    throw new Error('原生会话尚无可导出的对话内容');
  }
  let totalBytes = 0;
  for (const entry of extracted) totalBytes += entry.bytes;
  if (totalBytes <= maxBytes) {
    return {
      messages: extracted.map(({ role, text }) => ({ role, text })),
      truncated,
    };
  }
  const headBudget = Math.floor(maxBytes * 0.25);
  const head = [];
  let headBytes = 0;
  let headEnd = 0;
  for (let i = 0; i < extracted.length; i += 1) {
    if (head.length > 0 && headBytes + extracted[i].bytes > headBudget) break;
    if (extracted[i].bytes > maxBytes) break;
    head.push(extracted[i]);
    headBytes += extracted[i].bytes;
    headEnd = i + 1;
  }
  const tailBudget = Math.max(0, maxBytes - headBytes);
  const tail = [];
  let tailBytes = 0;
  for (let i = extracted.length - 1; i >= headEnd; i -= 1) {
    if (tail.length > 0 && tailBytes + extracted[i].bytes > tailBudget) break;
    if (headBytes + tailBytes + extracted[i].bytes > maxBytes) break;
    tail.push(extracted[i]);
    tailBytes += extracted[i].bytes;
  }
  tail.reverse();
  const kept = [...head, ...tail];
  if (!kept.length) {
    const last = extracted[extracted.length - 1];
    kept.push({ role: last.role, text: truncateUtf8(last.text, maxBytes).text });
  }
  return {
    messages: kept.map(({ role, text }) => ({ role, text })),
    truncated: true,
  };
}
