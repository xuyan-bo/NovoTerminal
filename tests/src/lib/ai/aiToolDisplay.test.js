import { it, expect } from 'vitest';
import { nodeIcon, toolDisplay, xferPct } from '@/src/lib/ai/aiToolDisplay';

it('uses tool-specific approval labels and safe fallbacks for unknown tools', () => {
  expect(toolDisplay('upload_file')).toMatchObject({ icon: 'Upload', approval: 'ai.needUpload' });
  expect(toolDisplay('constructor')).toBeUndefined();
  expect(nodeIcon({ nk: 'cmd', name: 'unknown' })).toBe('Document');
  expect(nodeIcon({ nk: 'cmd', name: 'upload_file', state: 'denied' })).toBe('CircleClose');
  expect(xferPct({ progress: { totalBytes: 4, bytes: 3, total: 2, done: 1 } })).toBe(75);
  expect(xferPct({ progress: { total: 2, done: 3 } })).toBe(100);
});
