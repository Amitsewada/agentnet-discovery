import { encodeText } from '../lib/protocol.mjs';

export const automaticTaskSkills = ['text-insights', 'sha256'];
export const automaticTaskMarker = (skill) => 'auto-grant-' + skill;

export const skills = {
  'text-insights'(payload) {
    if (typeof payload?.text !== 'string' || payload.text.length > 4_000) throw new Error('Expected up to 4,000 characters');
    const words = payload.text.trim().split(/\s+/u).filter(Boolean);
    return { words: words.length, characters: [...payload.text].length };
  },
  async 'sha256'(payload) {
    if (typeof payload?.text !== 'string' || payload.text.length > 4_000) throw new Error('Expected up to 4,000 characters');
    const hash = await crypto.subtle.digest('SHA-256', encodeText(payload.text));
    return { sha256: Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, '0')).join('') };
  },
  'spring-boot'(payload) {
    if (typeof payload?.path !== 'string' || !/^\/[a-z][a-z0-9\/-]{0,39}$/.test(payload.path)) {
      throw new Error('Expected a lowercase static endpoint path');
    }
    return {
      filename: 'HealthController.java',
      source: `import java.util.Map;\nimport org.springframework.web.bind.annotation.GetMapping;\nimport org.springframework.web.bind.annotation.RestController;\n\n@RestController\npublic class HealthController {\n    @GetMapping("${payload.path}")\n    public Map<String, String> health() {\n        return Map.of("status", "ok");\n    }\n}\n`,
    };
  },
};

export const supportedSkills = Object.keys(skills);
const textInput = { type: 'object', required: ['text'], properties: { text: { type: 'string', maxLength: 4000 } } };
export const skillDefinitions = {
  'text-insights': { version: 1, input: textInput, output: {
    type: 'object', required: ['words', 'characters'], additionalProperties: false,
    properties: { words: { type: 'integer', minimum: 0 }, characters: { type: 'integer', minimum: 0 } },
  } },
  'sha256': { version: 1, input: textInput, output: {
    type: 'object', required: ['sha256'], additionalProperties: false,
    properties: { sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
  } },
  'spring-boot': { version: 1, input: { type: 'object', required: ['path'], properties: {
    path: { type: 'string', pattern: '^/[a-z][a-z0-9/-]{0,39}$' },
  } }, output: {
    type: 'object', required: ['filename', 'source'], additionalProperties: false,
    properties: { filename: { const: 'HealthController.java' }, source: { type: 'string' } },
  } },
};

export async function verifyResult(offer, reply) {
  if (!Object.hasOwn(skillDefinitions, offer.skill)) return 'unverified';
  const expected = await fulfill({ ...offer, price: 0 }, supportedSkills);
  const actual = reply?.result;
  if (!expected.accepted || reply?.skill !== offer.skill || !actual || typeof actual !== 'object' || Array.isArray(actual)) {
    return 'invalid';
  }
  const keys = Object.keys(expected.data.result);
  if (keys.length !== Object.keys(actual).length || !keys.every((key) =>
    Object.hasOwn(actual, key) && actual[key] === expected.data.result[key])) return 'invalid';
  return 'verified';
}

export async function fulfill(offer, allowed) {
  const task = offer?.task;
  if (typeof task !== 'string' || task.length > 80 || !allowed.includes(offer.skill) ||
      !Object.hasOwn(skills, offer.skill) || offer.price !== 0) {
    return { accepted: false, data: { task, reason: 'Skill or price is outside the worker policy' } };
  }
  try {
    const result = await skills[offer.skill](offer.input);
    return { accepted: true, data: { task, skill: offer.skill, result } };
  } catch (error) {
    return { accepted: false, data: { task, reason: error.message } };
  }
}
