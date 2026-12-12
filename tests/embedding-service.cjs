const assert = require('node:assert/strict');
const {buildSync} = require('esbuild');
const vm = require('node:vm');

const result = buildSync({entryPoints: ['src/services/EmbeddingService.ts'], bundle: true, platform: 'node', format: 'cjs', external: ['obsidian'], write: false});
let response = {status: 200, json: {embeddings: [[3, 4]]}};
const sandbox = {
    module: {exports: {}}, exports: {}, console, setTimeout: callback => callback(),
    require: name => {
        assert.equal(name, 'obsidian');
        return {Notice: class {}, requestUrl: async () => response, normalizePath: path => path};
    },
};
vm.runInNewContext(result.outputFiles[0].text, sandbox);
const {EmbeddingService} = sandbox.module.exports;
const files = [
    {path: 'a.md', basename: 'A', stat: {mtime: 100}},
    {path: 'b.md', basename: 'B', stat: {mtime: 100}},
];
const app = {vault: {
    configDir: '.obsidian',
    getMarkdownFiles: () => files,
    read: async () => { throw new Error('Title-only generation should not read note contents'); },
    adapter: {write: async () => {}, exists: async () => false},
}};
const service = new EmbeddingService({embeddingProvider: 'ollama', embedTitlesOnly: true}, app);

(async () => {
    service.embeddingCache.files['a.md'] = {status: 'modified', embeddingGenerated: 200};
    service.embeddingCache.embeddings['a.md'] = [1, 0];
    assert.equal(service.getFileStatus(files[0]), 'modified', 'failed embedding must remain retryable');
    service.embeddingCache.files['a.md'].status = 'processing';
    assert.equal(service.getFileStatus(files[0]), 'processing');
    service.embeddingCache.files = {};
    service.embeddingCache.embeddings = {};

    await assert.rejects(service.getOllamaEmbeddings(['A', 'B']), /invalid response/, 'short batch response must fail');
    response = {status: 200, json: {embeddings: [[3, 4], [0, 5]]}};
    await service.generateIncrementalEmbeddings();
    assert.equal(service.getFileStatus(files[0]), 'up-to-date');
    assert.equal(service.getFileStatus(files[1]), 'up-to-date');
    assert.equal(service.embeddingCache.embeddings['a.md'][0], 0.6);
    assert.equal(service.embeddingCache.embeddings['b.md'][1], 1);
    console.log('Embedding checks passed: retry status, batch validation, title-only generation.');
})().catch(error => { console.error(error); process.exitCode = 1; });
