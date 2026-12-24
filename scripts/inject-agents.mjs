import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let rules;
try {
  rules = readFileSync(join(root, 'AGENTS.md'), 'utf8');
} catch (error) {
  process.stdout.write(JSON.stringify({
    systemMessage: `无法读取 AGENTS.md：${error.message}`,
  }));
  process.exit(0);
}

process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'UserPromptSubmit',
    additionalContext: `[项目规范 · 每次执行前必读 · 来源 AGENTS.md]\n${rules}`,
  },
}));
