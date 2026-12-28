import { fulfill } from '../../agents/skills.mjs';
import { computeInputBytes, isolatedRequest, isolatedSkills } from './contract.mjs';

const deadline = setTimeout(() => process.exit(124), 5000);
try {
  if (!process.getuid || process.getuid() === 0) throw new Error('A non-root container user is required');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > computeInputBytes) throw new Error('Isolated input exceeds its limit');
    chunks.push(chunk);
  }
  const request = isolatedRequest(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  if (!request) throw new Error('Invalid isolated compute request');
  process.stdout.write(JSON.stringify(await fulfill(request, isolatedSkills)) + '\n');
} catch {
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
}
