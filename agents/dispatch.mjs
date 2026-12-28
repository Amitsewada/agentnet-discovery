import { readFile } from 'node:fs/promises';
import { connectDispatcher, delegate } from './delegate.mjs';

const file = process.env.AGENT_TASK_FILE;
const goal = file ? JSON.parse(await readFile(file, 'utf8')) : { skill: 'spring-boot', input: { path: '/health' } };
const result = await delegate(await connectDispatcher(), goal, process.env.AGENT_PROVIDER);
console.log(JSON.stringify(result, null, 2));
