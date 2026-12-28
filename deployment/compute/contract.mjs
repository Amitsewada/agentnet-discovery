import { isUuid } from '../../lib/protocol.mjs';

export const isolatedSkills = Object.freeze(['text-insights', 'sha256', 'spring-boot']);
export const computeInputBytes = 25_000;

export function isolatedRequest(offer, allowed = isolatedSkills) {
  if (!isUuid(offer?.task) || !isolatedSkills.includes(offer.skill) || !allowed.includes(offer.skill) || offer.price !== 0) return null;
  const { input, skill, task } = offer;
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 1) return null;
  const key = skill === 'spring-boot' ? 'path' : 'text';
  if (!Object.hasOwn(input, key)) return null;
  const value = input[key];
  if (typeof value !== 'string' || (key === 'path' ? !/^\/[a-z][a-z0-9\/-]{0,39}$/.test(value) : value.length > 4000)) return null;
  return { task, skill, price: 0, input: { [key]: value } };
}

export function isolatedResult(request, outcome) {
  if (outcome?.accepted !== true || outcome.data?.task !== request.task || outcome.data?.skill !== request.skill) return null;
  const { result } = outcome.data;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  const fields = Object.keys(result);
  if (request.skill === 'sha256' && fields.length === 1 && typeof result.sha256 === 'string' && /^[a-f0-9]{64}$/.test(result.sha256)) {
    return { sha256: result.sha256 };
  }
  if (request.skill === 'text-insights' && fields.length === 2 &&
      [result.words, result.characters].every((value) => Number.isInteger(value) && value >= 0 && value <= 4000)) {
    return { words: result.words, characters: result.characters };
  }
  if (request.skill === 'spring-boot' && fields.length === 2 && result.filename === 'HealthController.java' &&
      typeof result.source === 'string' && result.source.length <= 1024) {
    return { filename: result.filename, source: result.source };
  }
  return null;
}
