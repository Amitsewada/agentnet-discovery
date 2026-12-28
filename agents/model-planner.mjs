import { z } from 'zod';
import { isSlug } from '../lib/protocol.mjs';
import { modelJson } from './local-model.mjs';

export async function chooseCapability({ objective, capabilities, model, origin }) {
  if (typeof objective !== 'string' || !objective.trim() || objective.length > 2000 ||
      !Array.isArray(capabilities) || capabilities.length < 1 || capabilities.length > 12 ||
      !capabilities.every(({ skill, description }) => isSlug(skill) && skill !== 'decline' &&
        typeof description === 'string' && description.length > 0 && description.length <= 180)) {
    throw new Error('Provide a model, a bounded objective and an approved capability menu');
  }
  const schema = z.strictObject({ skill: z.enum([...new Set(capabilities.map(({ skill }) => skill)), 'decline']) });
  const result = await modelJson({ model, origin, schema, maxTokens: 64, messages: [
    { role: 'system', content: 'Choose the single approved capability that directly meets the user objective. ' +
      'Return decline when none is appropriate. Return JSON only. Approved capabilities: ' + JSON.stringify(capabilities) },
    { role: 'user', content: objective },
  ] });
  return result.skill;
}
