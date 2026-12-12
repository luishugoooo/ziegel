declare module 'citeproc' {
  export class Engine {
    constructor(
      sys: {
        retrieveLocale: (language: string) => string;
        retrieveItem: (id: string) => unknown;
      },
      style: string,
      lang: string,
    );
    setOutputFormat(format: 'text' | 'html'): void;
    updateItems(ids: string[]): void;
    makeCitationCluster(items: { id: string }[]): string;
    makeBibliography(): [unknown, string[]] | false;
  }
}
