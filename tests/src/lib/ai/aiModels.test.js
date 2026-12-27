import { expect, it } from 'vitest';
import { cleanService, contextK, newModel, toTokens } from '@/src/lib/ai/aiModels';

it('round-trips the model context in tokens and strips form-only state', () => {
  const model = { ...newModel('fixture'), outputTokens: 4096, testing: true };
  expect(toTokens(contextK(model.contextTokens, model.id), model.id)).toBe(model.contextTokens);
  const saved = cleanService({ id: 'a', name: ' Test ', models: [model], draft: true });
  expect(saved.name).toBe('Test');
  expect(saved).not.toHaveProperty('draft');
  expect(saved.models[0]).not.toHaveProperty('testing');
  expect(saved.models[0].outputTokens).toBe(4096);
});
