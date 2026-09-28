export * from "./intents.js";
export * from "./classifier.js";
export * from "./answer.js";
// NOTE: the labelled paraphrase corpus is deliberately NOT re-exported here.
// It is test fixture data (tests/classifier-corpus.test.ts imports it by path)
// and re-exporting it put ~57 question strings into every browser bundle.
