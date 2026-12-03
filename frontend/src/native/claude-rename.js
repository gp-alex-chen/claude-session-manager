import { renameSession, deleteSession } from '@anthropic-ai/claude-agent-sdk/core';

// This helper calls the official offline mutation API; it never creates a query.
async function main() {
  const { operation = 'rename', sessionId, title, dir } = JSON.parse(process.argv[2]);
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
