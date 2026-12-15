import { renameSession, deleteSession } from '@anthropic-ai/claude-agent-sdk/core';
import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { exportConversationMessages, latestAssistantExcerpt } from './review-excerpt.js';

// Official offline session APIs only; reading, export, rename and delete never create a query.
async function main() {
  const { operation = 'rename', sessionId, title, dir } = JSON.parse(process.argv[2]);
  if (operation === 'read') {
    const messages = await getSessionMessages(sessionId, { dir });
    process.stdout.write(JSON.stringify(latestAssistantExcerpt(messages)) + '\n');
    return;
  }
  if (operation === 'export') {
    const messages = await getSessionMessages(sessionId, { dir });
    process.stdout.write(JSON.stringify(exportConversationMessages(messages)) + '\n');
    return;
  }
  if (operation === 'delete') {
    await deleteSession(sessionId, { dir });
    process.stdout.write(JSON.stringify({ sessionId, deleted: true }) + '\n');
    return;
  }
  if (operation !== 'rename') throw new Error('Unknown session mutation');
  await renameSession(sessionId, title, { dir });
  process.stdout.write(JSON.stringify({ sessionId, title, renamed: true }) + '\n');
}

main().catch((error) => {
  process.stderr.write(String(error.message || error) + '\n');
  process.exitCode = 1;
});
