import { Notice, TFile, App, requestUrl, normalizePath } from 'obsidian';
import { BetterGraphSettings, FileEmbeddingStatus, EmbeddingCache } from '../types';

export class EmbeddingService {
    private openaiApiKey: string;
    private embeddingProvider: 'openai' | 'ollama';
    private ollamaEndpoint: string;
    private ollamaModel: string;
    private embeddingWordSkip: number;
    private excludeHeadingsFromEmbedding: boolean;
    private embedTitlesOnly: boolean;
    public embeddingCache: EmbeddingCache;
    private app: App;

    constructor(settings: BetterGraphSettings, app: App) {
        this.openaiApiKey = settings.openaiApiKey;
        this.embeddingProvider = settings.embeddingProvider || 'ollama';
        this.ollamaEndpoint = settings.ollamaEndpoint || 'http://localhost:11434';
        this.ollamaModel = settings.ollamaModel || 'nomic-embed-text';
        this.embeddingWordSkip = settings.embeddingWordSkip || 0;
        this.excludeHeadingsFromEmbedding = settings.excludeHeadingsFromEmbedding ?? true;
        this.embedTitlesOnly = settings.embedTitlesOnly ?? false;
        this.app = app;
        this.embeddingCache = {
            version: '1.0.0',
            files: {},
            embeddings: {}
        };
    }

    getLastUpdateTime(): number {
        const times = Object.values(this.embeddingCache.files)
            .map(f => f.embeddingGenerated)
            .filter(t => t > 0);
        
        return times.length > 0 ? Math.max(...times) : 0;
    }

    updateSettings(settings: BetterGraphSettings) {
        this.openaiApiKey = settings.openaiApiKey;
        this.embeddingProvider = settings.embeddingProvider || 'ollama';
        this.ollamaEndpoint = settings.ollamaEndpoint || this.ollamaEndpoint;
        this.ollamaModel = settings.ollamaModel || this.ollamaModel;
        this.embeddingWordSkip = settings.embeddingWordSkip || 0;
        this.excludeHeadingsFromEmbedding = settings.excludeHeadingsFromEmbedding ?? true;
        this.embedTitlesOnly = settings.embedTitlesOnly ?? false;
    }

    async loadCache(): Promise<void> {
        try {
            const cacheFile = normalizePath(`${this.app.vault.configDir}/plugins/graphene/embedding-cache.json`);
            
            if (await this.app.vault.adapter.exists(cacheFile)) {
                const data = await this.app.vault.adapter.read(cacheFile);
                this.embeddingCache = JSON.parse(data);
                // An interrupted generation cannot still be processing after a restart.
                for (const file of Object.values(this.embeddingCache.files)) {
                    if (file.status === 'processing') file.status = 'modified';
                }
            }
        } catch (error) {
            console.error('Failed to load embedding cache:', error);
        }
    }

    async saveCache(): Promise<void> {
        try {
            const cacheFile = normalizePath(`${this.app.vault.configDir}/plugins/graphene/embedding-cache.json`);
            
            await this.app.vault.adapter.write(
                cacheFile,
                JSON.stringify(this.embeddingCache, null, 2)
            );
        } catch (error) {
            console.error('Failed to save embedding cache:', error);
        }
    }

    getFileStatus(file: TFile): FileEmbeddingStatus['status'] {
        const cached = this.embeddingCache.files[file.path];
        
        if (!cached) {
            return 'new';
        }

        if (cached.status === 'processing') return 'processing';
        if (cached.status === 'modified' || !this.embeddingCache.embeddings[file.path]) {
            return 'modified';
        }
        
        if (file.stat.mtime > cached.embeddingGenerated) {
            return 'modified';
        }
        
        return 'up-to-date';
    }

    getEmbeddingStats() {
        const files = this.app.vault.getMarkdownFiles();
        const stats = {
            total: files.length,
            upToDate: 0,
            modified: 0,
            new: 0,
            processing: 0
        };
        
        for (const file of files) {
            const status = this.getFileStatus(file);
            switch (status) {
                case 'up-to-date': stats.upToDate++; break;
                case 'modified': stats.modified++; break;
                case 'new': stats.new++; break;
                case 'processing': stats.processing++; break;
            }
        }
        
        return stats;
    }

        getFileEmbedding(path: string): number[] | undefined {
        return this.embeddingCache.embeddings[path];
    }

    async generateIncrementalEmbeddings(
        onProgress?: (current: number, total: number, fileName: string) => void,
        onStatusUpdate?: () => void
    ): Promise<void> {
        const files = this.app.vault.getMarkdownFiles();
        const needsUpdate: TFile[] = [];
        
        // Check which files need updates
        for (const file of files) {
            const status = this.getFileStatus(file);
            if (status === 'new' || status === 'modified') {
                needsUpdate.push(file);
            }
        }
        
        if (needsUpdate.length === 0) {
            new Notice('All embeddings are up to date!');
            return;
        }
        
        console.debug(`[Embedding] Processing ${needsUpdate.length} files using provider: ${this.embeddingProvider}`);
        
        let processed = 0;
        let failed = 0;

        // When embedding titles only with Ollama, embed in batches of 64
        if (this.embedTitlesOnly && this.embeddingProvider === 'ollama') {
            const BATCH_SIZE = 64;

            for (let i = 0; i < needsUpdate.length; i += BATCH_SIZE) {
                const batch = needsUpdate.slice(i, i + BATCH_SIZE);

                // Mark batch as processing
                for (const file of batch) {
                    this.embeddingCache.files[file.path] = {
                        path: file.path,
                        lastModified: file.stat.mtime,
                        embeddingGenerated: Date.now(),
                        status: 'processing'
                    };
                }
                if (onStatusUpdate) onStatusUpdate();

                const inputs = batch.map(file => file.basename);

                try {
                    const embeddings = await this.getOllamaEmbeddings(inputs);

                    for (let j = 0; j < batch.length; j++) {
                        const file = batch[j];
                        const embedding = embeddings[j];

                        if (embedding && embedding.length > 0) {
                            this.embeddingCache.embeddings[file.path] = embedding;
                            this.embeddingCache.files[file.path].status = 'up-to-date';
                            this.embeddingCache.files[file.path].embeddingGenerated = Date.now();
                            processed++;
                        } else {
                            console.warn(`[Embedding] Empty embedding returned for ${file.path}`);
                            this.embeddingCache.files[file.path].status = 'modified';
                            failed++;
                        }

                        if (onProgress) {
                            onProgress(processed + failed, needsUpdate.length, file.basename);
                        }
                    }
                } catch (error) {
                    console.error(`Failed to generate embeddings for batch starting at ${i}:`, error);
                    failed += batch.length;
                    for (const file of batch) {
                        this.embeddingCache.files[file.path].status = 'modified';
                    }
                }

                await this.saveCache();
                if (onStatusUpdate) onStatusUpdate();

                // Rate limiting between batches
                await new Promise(resolve => setTimeout(resolve, 500));
            }

            await this.saveCache();
            if (onStatusUpdate) onStatusUpdate();

            const batchMessage = `Embeddings: ${processed} successful, ${failed} failed`;
            new Notice(batchMessage);
            console.debug(`[Embedding] Complete: ${batchMessage}`);
            return;
        }

        for (const file of needsUpdate) {
            // Update status to processing
            this.embeddingCache.files[file.path] = {
                path: file.path,
                lastModified: file.stat.mtime,
                embeddingGenerated: Date.now(),
                status: 'processing'
            };
            
            if (onStatusUpdate) onStatusUpdate();
            
            try {
                const cleanedText = this.embedTitlesOnly
                    ? file.basename
                    : this.extractHeadingsAndFirstWords(await this.app.vault.read(file));
                
                console.debug(`[Embedding] Processing ${file.path}, text length: ${cleanedText.length}`);
                
                // Get embedding
                const embedding = await this.getEmbedding(cleanedText);
                
                console.debug(`[Embedding] Got embedding for ${file.path}, length: ${embedding?.length}`);
                
                if (embedding && embedding.length > 0) {
                    this.embeddingCache.embeddings[file.path] = embedding;
                    this.embeddingCache.files[file.path].status = 'up-to-date';
                    this.embeddingCache.files[file.path].embeddingGenerated = Date.now();
                    console.debug(`[Embedding] Stored embedding for ${file.path}`);
                    processed++;
                } else {
                    console.warn(`[Embedding] Empty embedding returned for ${file.path}`);
                    failed++;
                }
                
                if (onProgress) {
                    onProgress(processed + failed, needsUpdate.length, file.basename);
                }
                
                // Save cache periodically
                if (processed % 10 === 0) {
                    await this.saveCache();
                }
                
                // Rate limiting - wait 500ms between requests to avoid 429 errors
                await new Promise(resolve => setTimeout(resolve, 500));
                
            } catch (error) {
                console.error(`Failed to generate embedding for ${file.path}:`, error);
                failed++;
                
                // If quota exceeded, stop immediately
                if (error.message && error.message.includes('429')) {
                    new Notice('OpenAI API quota exceeded. Please check your API key and billing at platform.openai.com.', 10000);
                    break;
                }
                
                // Mark as failed (modified) so it can be retried
                this.embeddingCache.files[file.path].status = 'modified';
            }
        }

        
        await this.saveCache();
        if (onStatusUpdate) onStatusUpdate();
        
        const message = `Embeddings: ${processed} successful, ${failed} failed`;
        new Notice(message);
        console.debug(`[Embedding] Complete: ${message}`);
    }

    async clearCache(): Promise<void> {
        this.embeddingCache = {
            version: '1.0.0',
            files: {},
            embeddings: {}
        };
        await this.saveCache();
    }

    async getEmbedding(text: string): Promise<number[]> {
        if (this.embeddingProvider === 'ollama') {
            return this.getOllamaEmbedding(text);
        } else {
            return this.getOpenAIEmbedding(text);
        }
    }

    private async getOllamaEmbedding(text: string): Promise<number[]> {
        try {
            const response = await requestUrl({
                url: `${this.ollamaEndpoint}/api/embeddings`,
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: this.ollamaModel,
                    prompt: text
                })
            });

            if (response.status !== 200) {
                throw new Error(`Ollama error: ${response.status} - ${response.text}`);
            }

            const data = response.json;
            if (!data || !Array.isArray(data.embedding)) {
                throw new Error('Ollama returned invalid response - make sure the model is pulled');
            }

            const vec: number[] = data.embedding;
            // Normalize to unit vector
            let norm = 0;
            for (const v of vec) norm += v * v;
            norm = Math.sqrt(norm) || 1;
            return vec.map(v => v / norm);
        } catch (error) {
            if (error instanceof Error && error.message.includes('ECONNREFUSED')) {
                throw new Error('Cannot connect to Ollama. Make sure Ollama is running (ollama serve)');
            }
            console.error('Ollama embedding error:', error);
            throw error;
        }
    }

    private async getOllamaEmbeddings(inputs: string[]): Promise<number[][]> {
        try {
            const response = await requestUrl({
                url: `${this.ollamaEndpoint}/api/embed`,
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: this.ollamaModel,
                    input: inputs
                })
            });

            if (response.status !== 200) {
                throw new Error(`Ollama error: ${response.status} - ${response.text}`);
            }

            const data = response.json;
            if (!data || !Array.isArray(data.embeddings) || data.embeddings.length !== inputs.length ||
                !data.embeddings.every((vec: unknown) => Array.isArray(vec) && vec.length > 0 &&
                    vec.every((value: unknown) => typeof value === 'number' && Number.isFinite(value)))) {
                throw new Error('Ollama returned invalid response - make sure the model is pulled');
            }

            // Normalize each vector to unit length
            return (data.embeddings as number[][]).map(vec => {
                let norm = 0;
                for (const v of vec) norm += v * v;
                norm = Math.sqrt(norm) || 1;
                return vec.map(v => v / norm);
            });
        } catch (error) {
            if (error instanceof Error && error.message.includes('ECONNREFUSED')) {
                throw new Error('Cannot connect to Ollama. Make sure Ollama is running (ollama serve)');
            }
            console.error('Ollama batch embedding error:', error);
            throw error;
        }
    }

    private async getOpenAIEmbedding(text: string): Promise<number[]> {
        if (!this.openaiApiKey) {
            throw new Error('OpenAI API key not configured');
        }

        try {
            const response = await requestUrl({
                url: 'https://api.openai.com/v1/embeddings',
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.openaiApiKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    input: text,
                    model: 'text-embedding-3-small'
                })
            });

            if (response.status !== 200) {
                const errorData = response.json;
                throw new Error(`OpenAI API error: ${response.status} - ${errorData.error?.message || 'Unknown error'}`);
            }

            const data = response.json;
            const vec: number[] = data.data[0].embedding;
            // Normalize to unit vector
            let norm = 0;
            for (const v of vec) norm += v * v;
            norm = Math.sqrt(norm) || 1;
            return vec.map(v => v / norm);
        } catch (error) {
            console.error('OpenAI embedding error:', error);
            throw error;
        }
    }

    async storeEmbedding(id: string, embedding: number[], metadata: Record<string, unknown> = {}): Promise<void> {
        // if (!this.pineconeApiKey || !this.pineconeEnvironment || !this.pineconeIndexName) {
        //     // Skip Pinecone storage if not configured
        //     return;
        // }

        // try {
        //     const response = await fetch(`https://${this.pineconeIndexName}-${this.pineconeEnvironment}.svc.pinecone.io/vectors/upsert`, {
        //         method: 'POST',
        //         headers: {
        //             'Api-Key': this.pineconeApiKey,
        //             'Content-Type': 'application/json',
        //         },
        //         body: JSON.stringify({
        //             vectors: [{
        //                 id: id,
        //                 values: embedding,
        //                 metadata: metadata
        //             }]
        //         })
        //     });

        //     if (!response.ok) {
        //         throw new Error(`Pinecone API error: ${response.statusText}`);
        //     }
        // } catch (error) {
        //     console.error('Error storing embedding in Pinecone:', error);
        //     // Don't throw error here to allow local operation
        // }
    }

    calculateCosineSimilarity(vec1: number[], vec2: number[]): number {
        if (vec1.length !== vec2.length) {
            throw new Error('Vectors must have the same length');
        }

        let dotProduct = 0;
        let magnitude1 = 0;
        let magnitude2 = 0;

        for (let i = 0; i < vec1.length; i++) {
            dotProduct += vec1[i] * vec2[i];
            magnitude1 += vec1[i] * vec1[i];
            magnitude2 += vec2[i] * vec2[i];
        }

        magnitude1 = Math.sqrt(magnitude1);
        magnitude2 = Math.sqrt(magnitude2);

        if (magnitude1 === 0 || magnitude2 === 0) {
            return 0;
        }

        return dotProduct / (magnitude1 * magnitude2);
    }

    extractHeadingsAndFirstWords(content: string, wordLimit: number = 100): string {
        const wordSkip = this.embeddingWordSkip;
        const excludeHeadings = this.excludeHeadingsFromEmbedding;

        // Extract all headings
        const headingRegex = /^#{1,6}\s+(.+)$/gm;
        const headings: string[] = [];
        let match;
        
        while ((match = headingRegex.exec(content)) !== null) {
            headings.push(match[1].trim());
        }

        // Remove frontmatter
        const contentWithoutFrontmatter = content.replace(/^---[\s\S]*?---\n?/m, '');
        
        // Remove headings from content to get body text
        const bodyText = contentWithoutFrontmatter
            .replace(/^#{1,6}\s+.*$/gm, '') // Remove headings
            .replace(/```[\s\S]*?```/g, '') // Remove code blocks
            .replace(/\[.*?\]\(.*?\)/g, '') // Remove links
            .trim();

        // Get first N words from body text
        const words = bodyText.split(/\s+/).filter(word => word.length > 0);
        // Remove common boilerplate / filler words that inflate similarity
        const STOP = new Set([
            'the','a','an','and','or','of','in','to','for','on','with','by','at','from','this','that','is','are','be','it','as','was','were','will','can','could','should','would','have','has','had','about','note','daily','template','summary','tags'
        ]);
        const filteredWords = words.filter(w => !STOP.has(w.toLowerCase()));
        
        // Apply skip and limit
        const startIdx = Math.max(0, wordSkip);
        const endIdx = Math.min(filteredWords.length, startIdx + wordLimit);
        const selectedWords = filteredWords.slice(startIdx, endIdx);
        const firstWords = selectedWords.join(' ');

        // Combine headings and body (or exclude headings if configured)
        let combinedText: string;
        if (excludeHeadings) {
            combinedText = firstWords;
        } else {
            const headingText = headings.join(' | ');
            combinedText = headingText ? `${headingText}\n\n${firstWords}` : firstWords;
        }

        return combinedText.trim();
    }    cleanTextForEmbedding(content: string): string {
        // Extract headings and first 100 words instead of full content
        const extractedText = this.extractHeadingsAndFirstWords(content);
        
        // Clean the extracted text
        return extractedText
            .replace(/\*\*(.*?)\*\*/g, '$1') // Remove bold
            .replace(/\*(.*?)\*/g, '$1') // Remove italic
            .replace(/\[(.*?)\]\(.*?\)/g, '$1') // Remove links, keep text
            .replace(/`(.*?)`/g, '$1') // Remove inline code
            .replace(/\n{3,}/g, '\n\n') // Normalize line breaks
            .trim();
    }

    // Optional: Method to get estimated token count (rough approximation)
    estimateTokenCount(text: string): number {
        // Rough estimation: 1 token ≈ 4 characters for English text
        return Math.ceil(text.length / 4);
    }

    // Optional: Method to check if text is within token limits
    isWithinTokenLimit(text: string, maxTokens: number = 8191): boolean {
        const estimatedTokens = this.estimateTokenCount(text);
        return estimatedTokens <= maxTokens;
    }
}
