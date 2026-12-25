const { contextBridge, webFrame } = require('electron');
contextBridge.exposeInMainWorld('spellcheck', {
  isWordMisspelled: (word) => webFrame.isWordMisspelled(word),
  getWordSuggestions: (word) => webFrame.getWordSuggestions(word),
});
