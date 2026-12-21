import { parseMarkdown } from '@/src/lib/markdown';

self.onmessage = ({ data }) => {
  self.postMessage(parseMarkdown(data));
};
