importScripts('chomvc-owl.js');

let wasmModule = null;

//let accumulatedVcfText = ""; // 🎯 Local text block accumulator

//function _js_vcf_line_callback(ptr) {
    // 🎯 Append lines cleanly inside worker memory instead of blowing up the message thread
//    accumulatedVcfText += UTF8ToString(ptr) + "\n"; 
//}

Module.onRuntimeInitialized = function() {
    wasmModule = Module;
    
    // 🔍 【デバッグ機能】エクスポートされている全関数をスキャンしてログに送る
    try {
        const allKeys = Object.keys(wasmModule);
        const wasmFunctions = allKeys.filter(k => k.startsWith('_wasm_') || k.startsWith('_run_'));
        
        self.postMessage({ 
            type: 'stdout', 
            data: `⚙️ Functions detected in the Wasm module: [ ${wasmFunctions.join(', ')} ]` 
        });

        if (wasmModule.asm) {
            const asmKeys = Object.keys(wasmModule.asm);
            const asmFunctions = asmKeys.filter(k => k.includes('fasta') || k.includes('index') || k.includes('chomvc'));
            self.postMessage({ 
                type: 'stdout', 
                data: `⚙️ asm internal functions: [ ${asmFunctions.join(', ')} ]` 
            });
        }
    } catch (e) {
        self.postMessage({ type: 'stdout', data: `🚨 [DEBUG] Error in scanning functions: ${e.message}` });
    }

    self.postMessage({ type: 'wasm_ready', data: 'Wasm Core Runtime Engine connection successful. 3GB fixed memory mounted.' });
};


// ====================================================================
// 🎯 【バグ修正・バッチ対応】指示の type で処理を完全に受け分ける
// ====================================================================
self.onmessage = async function(event) {
    const { type } = event.data;

    try {
        if (!wasmModule) {
            self.postMessage({ type: 'error', data: 'Launching Wasm mapping engine in background... Please wait.' });
            return;
        }

        // 🧬 A. リファレンス構築フェーズ（バッチ全体の最初のみ app.js から1回だけ呼ばれる）
        if (type === 'INITIALIZE_INDEX') {
            const { indexFile, kmerSize, isFastaReference, isProtein } = event.data;
            const isProteinMode = isProtein ? true : false;
            const idxSize = indexFile.size;

            if (typeof wasmModule._wasm_reset_quant_counters === 'function') {
                wasmModule._wasm_reset_quant_counters();
            }
            
            const idxPtr = wasmModule._malloc(idxSize); 
            const idxHeapView = new Uint8Array(wasmModule.HEAPU8.buffer, idxPtr, idxSize);

            const idxStream = indexFile.stream();
            const idxReader = idxStream.getReader();
            let idxOffset = 0;

            while (true) {
                const { done, value } = await idxReader.read();
                if (done) break;
                idxHeapView.set(value, idxOffset); 
                idxOffset += value.length;
            }

            let loadSuccess = false;
            let loadFastaFunc = wasmModule._wasm_load_fasta_stream || (wasmModule.asm && wasmModule.asm._wasm_load_fasta_stream);
            
            // 🎯【ピンポイント修正】JSからWasmへ引数を引き渡す際、isProteinMode を末尾に必ず付与する
            if (isFastaReference && loadFastaFunc) {
                self.postMessage({ type: 'stdout', data: `Building the on-memory workspace from the FASTA sequence...` });
                // 💡 C++側の引数: (buffer_ptr, buffer_len, kmer_len, is_protein_mode)
                loadSuccess = loadFastaFunc(idxPtr, idxSize, kmerSize, isProteinMode);
            } else {
                self.postMessage({ type: 'stdout', data: `Loading and mounting the index file...` });
                // 💡 C++側の引数: (buffer_ptr, buffer_len, is_protein_mode)
                loadSuccess = wasmModule._wasm_load_index_stream(idxPtr, idxSize, isProteinMode);
            }

            wasmModule._free(idxPtr); 


            if (!loadSuccess) {
                self.postMessage({ type: 'error', data: 'Reference mapping failed.' });
                return;
            }

            self.postMessage({ type: 'stdout', data: 'Reference mapping workspace is ready.' });

            // ====================================================================
            // 【ストリーミング版】細切れチャンクの回収処理
            // ====================================================================
            if (event.data.isBuildOnly) {
                self.postMessage({ type: 'stdout', data: 'Extracting binary data sequentially into 4MB chunks to protect memory footprints...' });
                
                // Wasm側にシリアライズのサイズ逆算とポインタ走査を準備させる指示
                wasmModule._wasm_prepare_index_export();

                // ポインタ受取用の一時スタックメモリ（4B + 8B = 12バイト）を仮設
                const outChunkSizePtr = wasmModule._malloc(4);
                const outTotalSizePtr = wasmModule._malloc(8);

                let bigBuffer = null;
                let fileOffset = 0;

                while (true) {
                    // C++側の小分け関数から、今回の4MBチャンクの先頭アドレスをキック
                    const bufPtr = wasmModule._wasm_pump_index_chunk(outChunkSizePtr, outTotalSizePtr);
                    const chunkSize = wasmModule.HEAPU32[outChunkSizePtr >>> 2];
                    
                    // 終端に達したらループを脱出
                    if (chunkSize === 0 || !bufPtr) break;

                    if (!bigBuffer) {
                        // 1回目：ファイル全体の正確な実サイズが判明するため、JSのメモリ側に一括アロケート（JS側のメモリ確保はWasmの4GB制限を受けないため安全）
                        // 💡 注: 低位32bitのみでサイズを安全にハンドリング
                        const totalBytes = wasmModule.HEAPU32[outTotalSizePtr >>> 2];
                        bigBuffer = new Uint8Array(totalBytes);
                        self.postMessage({ type: 'stdout', data: `Allocating layout memory for entire index structures in JavaScript layer: ${(totalBytes / 1024 / 1024).toFixed(1)} MB` });
                    }

                    // WasmのHEAPU8の4MBの小窓から、JS側の大域バッファの該当位置へデータを直接転写
                    const chunkView = new Uint8Array(wasmModule.HEAPU8.buffer, bufPtr, chunkSize);
                    bigBuffer.set(chunkView, fileOffset);
                    fileOffset += chunkSize;

                    // ブラウザのフリーズを防ぐための非同期Yield
                    await new Promise(resolve => setTimeout(resolve, 0));
                }

                // 一時ポインタメモリのクリーンアップ解放
                wasmModule._free(outChunkSizePtr);
                wasmModule._free(outTotalSizePtr);

                if (bigBuffer && fileOffset > 0) {
                    self.postMessage({ type: 'stdout', data: `Extraction complete: Recivered total ${(fileOffset / 1024 / 1024).toFixed(1)} MB of compiled index layout.` });
                    
                    // 巨大なバイナリデータをメインスレッド（app.js）に、Transferable（ゼロコピー）で移動
                    self.postMessage({ 
                        type: 'BUILD_INDEX_COMPLETE', 
                        data: bigBuffer 
                    }, [bigBuffer.buffer]);
                    return;
                } else {
                    self.postMessage({ type: 'error', data: 'An exception occurred during Wasm streaming export processing.' });
                    return;
                }
            }

            // 通常のマッピング解析ループに進む場合は、従来通りREADYを返してapp.jsのキューを始動させる
            self.postMessage({ type: 'INDEX_READY' }); 
            return;
        }


        // 🏁 B. 各サンプルのストリーミングマッピングフェーズ（サンプル数分、ループで繰り返し呼ばれる）
        if (type === 'MAP_SAMPLE') {
            const { fastqR1, fastqR2, isPairEnd, isProtein, runVariant, kmerSize, windowStep } = event.data;

            // 💡 前のサンプルの発現量カウントを完全にゼロリセットする
            wasmModule._wasm_reset_quant_counters();

            // ─── 🔴 R1リードのストリーミングスキャン ───
            // 🎯 【エラー完全修正ポイント】新仕様の引数「fastqR1.name」を正しく参照
            self.postMessage({ type: 'stdout', data: `FASTQ (${fastqR1.name}) streaming scan starting...` });

            const CHUNK_SIZE = 4 * 1024 * 1024; 
            const chunkPtr = wasmModule._malloc(CHUNK_SIZE);
            const chunkHeapView = new Uint8Array(wasmModule.HEAPU8.buffer, chunkPtr, CHUNK_SIZE);

            const fqStream = fastqR1.stream();
            const fqReader = fqStream.getReader();
            
            let leftoverString = ""; 
            let totalProcessedBytes = 0;

            while (true) {
                const { done, value } = await fqReader.read();
                if (done) break;

                totalProcessedBytes += value.length;
                let chunkText = leftoverString + new TextDecoder("utf-8").decode(value);
                let lastNewline = chunkText.lastIndexOf("\n");
                
                if (lastNewline === -1) { leftoverString = chunkText; continue; }

                let validChunkText = chunkText.substring(0, lastNewline + 1);
                leftoverString = chunkText.substring(lastNewline + 1);
                let encodedChunk = new TextEncoder().encode(validChunkText);
                
                let currentPtr = chunkPtr;
                let currentView = chunkHeapView;
                if (encodedChunk.length > CHUNK_SIZE) {
                    currentPtr = wasmModule._malloc(encodedChunk.length);
                    currentView = new Uint8Array(wasmModule.HEAPU8.buffer, currentPtr, encodedChunk.length);
                }

                currentView.set(encodedChunk, 0);

                // コア関数の駆動 (第5, 第6引数に画面から指定された -k と -W の動的変数を完全に連動)
                wasmModule._run_chomvc_wasm_chunk(currentPtr, encodedChunk.length, isProtein, runVariant, kmerSize, windowStep);

                if (encodedChunk.length > CHUNK_SIZE) wasmModule._free(currentPtr);

                self.postMessage({ 
                    type: 'progress', 
                    data: `Progress: ${(totalProcessedBytes / 1024 / 1024).toFixed(1)} MB complete` 
                });
            }

            if (leftoverString.trim().length > 0) {
                let encodedChunk = new TextEncoder().encode(leftoverString + "\n");
                chunkHeapView.set(encodedChunk, 0);
                wasmModule._run_chomvc_wasm_chunk(chunkPtr, encodedChunk.length, isProtein, runVariant, kmerSize, windowStep);
            }
            wasmModule._free(chunkPtr);

            // 🎯 【新規追加】C++側から一括出力されたVCF文字列を取得
            let finalVcfString = "";
            if (runVariant && typeof wasmModule._wasm_get_final_vcf === 'function') {
                const vcfPtr = wasmModule._wasm_get_final_vcf();
                finalVcfString = wasmModule.UTF8ToString(vcfPtr);
            }

            // ─── 💾 該当サンプル分のTSVマトリクスの回収とメインへの部分返却 ───
            const tsvPtr = wasmModule._wasm_get_final_counts_tsv();
            const finalTsvString = wasmModule.UTF8ToString(tsvPtr);

            // メインスレッド（app.jsの非同期ループ）に通知して、JS側の結合マトリクスに結果をスタックさせる
            self.postMessage({
                type: 'SAMPLE_COMPLETE',
                data: { 
                    counts: finalTsvString,
                    vcf: finalVcfString // 🎯 メインJS側が待っているプロパティ名にマッピング
                }
            });
            return;
        }

    } catch (err) {
        self.postMessage({ type: 'error', data: err.message });
    }
};
