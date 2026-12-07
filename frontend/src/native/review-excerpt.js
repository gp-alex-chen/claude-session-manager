export function latestAssistantExcerpt(messages, limit = 32 * 1024) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (item.type !== 'assistant' || item.parent_tool_use_id || item.parent_agent_id || item.message?.stop_reason === 'tool_use') continue;
    const content = item.message?.content;
    if (Array.isArray(content) && content.some(part => part.type === 'tool_use')) continue;
    const text = typeof content === 'string' ? content : Array.isArray(content)
      ? content.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : '';
    if (!text.trim()) continue;
    const truncated = Buffer.byteLength(text, 'utf8') > limit;
    let bounded = text;
    if (truncated) {
      let bytes = 0;bounded = '';
      for (const char of text) {bytes += Buffer.byteLength(char, 'utf8');if (bytes > limit) break;bounded += char;}
    }
    return {text:bounded, sourceId:item.uuid, source:'Claude 最近回复', truncated};
  }
  throw new Error('原生会话尚无可读取的回复');
}
