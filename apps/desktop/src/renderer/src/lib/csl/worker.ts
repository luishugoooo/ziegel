import apa from './apa.csl?raw';
import chicago from './chicago-author-date.csl?raw';
import locale from './en-US.xml?raw';
import { formatReferences } from './format';
import ieee from './ieee.csl?raw';
import mla from './modern-language-association.csl?raw';

const styles = { apa, mla, chicago, ieee };
type Input = {
  items: Parameters<typeof formatReferences>[0];
  style: keyof typeof styles;
  kind: 'citation' | 'bibliography';
};
self.onmessage = ({ data }: MessageEvent<Input>) => {
  try {
    self.postMessage(
      formatReferences(data.items, styles[data.style], locale, data.kind),
    );
  } catch (error) {
    self.postMessage({
      error:
        error instanceof Error
          ? error.message
          : 'Unable to format the selected sources.',
    });
  }
};
