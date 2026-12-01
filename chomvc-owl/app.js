let consoleDiv = document.getElementById('outputConsole');
let resultBox = document.getElementById('resultFileContent');
let runBtn = document.getElementById('runBtn');
let buildIndexBtn = document.getElementById('buildIndexBtn');

let selectedIndexFile = null; 
let selectedFastqFiles = []; 
let isWasmReady = false; 

let logBuffer = [];
let logTimer = null;

let finalVcfContent = ""; // 🎯 追加: 完成したVCFテキストをそのまま蓄積する文字列
let vcfBuffer = [];    

// Performance optimization: Throttled UI progress updater using requestAnimationFrame
let lastProgressUpdate = 0;
function throttleProgress(text) {
    const now = performance.now();
    if (now - lastProgressUpdate > 100) { // Limit DOM mutations to 100ms intervals
        if (runBtn) runBtn.textContent = text;
        lastProgressUpdate = now;
    }
}

if (consoleDiv) {
    consoleDiv.textContent = "⏳ Launching Wasm mapping engine in background... Please wait.\n";
}

const worker = new Worker('chomvc-owl/chomvc_worker.js?v=' + new Date().getTime());

worker.onmessage = function(event) {
    const msg = event.data;
    if (!msg) return;

    if (msg.type === 'wasm_ready') {
        isWasmReady = true;
        printConsole(`[Engine] ${msg.data}`);
        printConsole("✨ Engine is ready. Please select your reference (.chk/.fasta) and FASTQ files.\n");
        updateButtonState();
    }
    else if (msg.type === 'stdout') {
        printConsole(`[Engine] ${msg.data}`);
    } 
    else if (msg.type === 'progress') {
        throttleProgress(msg.data); 
    }
    //else if (msg.type === 'vcf_line') {
        // printConsole(`🧬 [Variant] ${msg.data}`);
    //     finalVcfContent += event.data.data.vcf;
    //}
    // else if (msg.type === 'protein_line') {
    //    printConsole(`🔬 [Align] ${msg.data}`);
    //}
    else if (msg.type === 'error') {
        printConsole(`❌ An error occurred: ${msg.data}`);
        if (runBtn) runBtn.disabled = false;
        if (buildIndexBtn) buildIndexBtn.disabled = false;
        updateButtonState();
    }
    else if (msg.type === 'BUILD_INDEX_COMPLETE') {
        printConsole("\n✨ [SUCCESS] 2-bit flat binary index has been compiled successfully inside Wasm heap memory!\n");
        printConsole("⚠️ Memory Guard Warning: To prevent WebAssembly allocation crashes, you must reload the page before processing FASTQ mapping.");
        
        if (buildIndexBtn) {
            buildIndexBtn.textContent = "Index Built";
            buildIndexBtn.style.background = "#6c757d";
            buildIndexBtn.disabled = true;
        }

        // Hard memory lock down to prevent secondary data allocation explosions
        if (runBtn) {
            runBtn.disabled = true;
            runBtn.setAttribute('disabled', 'disabled');
            runBtn.style.background = "#d9534f"; 
            runBtn.style.color = "#ffffff";
            runBtn.textContent = "🔄 Reload page to start analysis";
        }
        
        const container = document.getElementById('indexDownloadContainer');
        if (container) {
            container.style.display = "block"; 
            const outputChkName = selectedIndexFile ? selectedIndexFile.name.split('.')[0] + ".chk" : "reference_index.chk";
            setupDownloadButton('downloadChkBtn', msg.data, outputChkName);
        }
        updateButtonState();
    }
};

document.getElementById('fastaFileInput').addEventListener('change', (e) => {
    if (e.target.files && e.target.files.length > 0) {
        selectedIndexFile = e.target.files[0];
        printConsole(`📂 Reference file recognized: ${selectedIndexFile.name}`);
        window.isIndexAlreadyBuilt = false; 
        const container = document.getElementById('indexDownloadContainer');
        if (container) container.style.display = "none";
    } else {
        selectedIndexFile = null;
    }
    updateButtonState();
});

document.getElementById('fastqFileInput').addEventListener('change', (e) => {
    if (e.target.files && e.target.files.length > 0) {
        selectedFastqFiles = Array.from(e.target.files);
        printConsole(`📂 Loaded ${selectedFastqFiles.length} FASTQ file(s).`);
        
        setTimeout(() => {
            const previewBox = document.getElementById('fileListPreview');
            if (!previewBox) return;
            selectedFastqFiles.sort((a, b) => a.name.localeCompare(b.name));
            const isPairEnd = document.getElementById('pairEndCheckbox') ? document.getElementById('pairEndCheckbox').checked : false;
            
                        // 🎯 正しい app.js のファイルプレビュー＆構成登録
            let html = `<strong style="color:#0056b3;">📋 Batch Configuration Preview (${selectedFastqFiles.length} files):</strong><ul style="margin:5px 0 0 0; padding-left:18px;">`;
            
            selectedFastqFiles.forEach(file => {
                // 画面に読み込まれたファイル名をきれいにリストアップ
                html += `<li style="font-family:monospace;font-size:12px;">📄 ${file.name}</li>`;
            });
            
            html += "</ul>";
            previewBox.innerHTML = html;
            previewBox.style.display = "block";
        }, 50);

    } else {
        selectedFastqFiles = [];
        const previewBox = document.getElementById('fileListPreview');
        if (previewBox) previewBox.style.display = "none";
    }
    updateButtonState();
});

if (document.getElementById('pairEndCheckbox')) {
    document.getElementById('pairEndCheckbox').addEventListener('change', () => {
        if (selectedFastqFiles.length > 0) {
            document.getElementById('fastqFileInput').dispatchEvent(new Event('change'));
        }
    });
}

function printConsole(text) {
    if (!consoleDiv) return;
    logBuffer.push(text);
    if (!logTimer) {
        logTimer = setTimeout(() => {
            consoleDiv.textContent += logBuffer.join("\n") + "\n";
            consoleDiv.scrollTop = consoleDiv.scrollHeight;
            logBuffer = [];
            logTimer = null;
        }, 100);
    }
}

function updateButtonState() {
    if (!runBtn || !buildIndexBtn) return;
    
    if (selectedIndexFile && isWasmReady) {
        const isFasta = /\.(fasta|fa|fna)$/i.test(selectedIndexFile.name);
        if (isFasta) {
            buildIndexBtn.disabled = false;
            buildIndexBtn.style.background = "#17a2b8"; 
            buildIndexBtn.style.color = "#ffffff";
            buildIndexBtn.textContent = "🔨 Build Index";
        } else {
            buildIndexBtn.disabled = true;
            buildIndexBtn.style.background = "#6c757d";
            buildIndexBtn.style.color = "#ffffff";
            buildIndexBtn.textContent = "📦 Index Loaded";
        }
    } else {
        buildIndexBtn.disabled = true;
        buildIndexBtn.style.background = "#cccccc";
        buildIndexBtn.style.color = "#333333";
    }

    if (selectedIndexFile && selectedFastqFiles.length > 0 && isWasmReady) {
        // If the system was forced into a reload lock state, do not override it here
        if (runBtn.textContent.includes("Reload page")) return;
        
        runBtn.disabled = false;
        runBtn.removeAttribute('disabled');
        runBtn.style.background = "#28a745"; 
        runBtn.style.color = "#ffffff";
        runBtn.textContent = "🚀 Run Ultra-Fast Wasm Mapping";
    } else {
        if (runBtn.textContent.includes("Reload page")) return;
        runBtn.disabled = true;
        runBtn.style.background = "#cccccc";
        runBtn.style.color = "#333333";
        runBtn.textContent = !isWasmReady ? "⏳ Initializing Wasm Engine..." : "Please select files";
    }
}

runBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    if (!selectedIndexFile || selectedFastqFiles.length === 0 || !isWasmReady) return;

    finalVcfContent = "##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\n";

    // Start runtime stopwatch tracking
    const startTime = performance.now();

    runBtn.disabled = true;
    if (buildIndexBtn) buildIndexBtn.disabled = true;
    
    const isPairEnd = document.getElementById('pairEndCheckbox') ? document.getElementById('pairEndCheckbox').checked : false;
    const runVariant = document.getElementById('variantCheckbox') ? document.getElementById('variantCheckbox').checked : false;
    const isProtein = document.getElementById('proteinCheckbox') ? document.getElementById('proteinCheckbox').checked : false;
    
    const userKmer = document.getElementById('kmerInput').value;
    const kmerSize = userKmer ? parseInt(userKmer, 10) : (isProtein ? 6 : 20);
    const windowStep = document.getElementById('windowStepInput') ? parseInt(document.getElementById('windowStepInput').value, 10) : 20;

    let samples = [];
    selectedFastqFiles.sort((a, b) => a.name.localeCompare(b.name));

    selectedFastqFiles.forEach(file => {
        const sampleName = file.name.replace(/\.(fastq|fq).*/i, "");
        samples.push({ name: sampleName, r1: file, r2: null });
    });

    printConsole(`🎬 Initialized batch mapping pipeline for ${samples.length} sample(s).`);

    let globalMatrix = {
        samples: samples.map(s => s.name),
        counts: {}, 
        tpms: {},    
        lengths: {}  
    };

    if (!window.isIndexAlreadyBuilt) {
        printConsole(`🧬 Building on-memory reference workspace index structures...`);
        worker.postMessage({
            type: 'INITIALIZE_INDEX',
            indexFile: selectedIndexFile,
            kmerSize: kmerSize,
            isFastaReference: /\.(fasta|fa|fna)$/i.test(selectedIndexFile.name)
        });

        await new Promise(resolve => {
            const checkReady = (event) => {
                if (event.data.type === 'INDEX_READY') { worker.removeEventListener('message', checkReady); resolve(); }
            };
            worker.addEventListener('message', checkReady);
        });
        window.isIndexAlreadyBuilt = true;
    } else {
        printConsole(`🧬 Notice: Reference space is already allocated in Wasm memory. Skipping setup index steps.`);
    }

    for (let currentIdx = 0; currentIdx < samples.length; currentIdx++) {
        const sample = samples[currentIdx];
        printConsole(`\n🚀 [Batch: ${currentIdx + 1}/${samples.length}] Processing sample [ ${sample.name} ]...`);

        worker.postMessage({
            type: 'MAP_SAMPLE',
            fastqR1: sample.r1,
            fastqR2: sample.r2, 
            isPairEnd: isPairEnd,
            isProtein: isProtein,
            runVariant: runVariant,
            kmerSize: kmerSize,
            windowStep: windowStep
        });

        await new Promise(resolve => {
            const waitSample = (event) => {
                if (event.data.type === 'SAMPLE_COMPLETE') {
                    worker.removeEventListener('message', waitSample);

                    // 🎯 【バグ修正】Workerから一括回収したVCFテキストをバッファに安全に累積
                    if (runVariant && event.data.data.vcf) {
                        finalVcfContent += event.data.data.vcf;
                    }
                    
                    const lines = event.data.data.counts.trim().split("\n");
                    for (let l = 1; l < lines.length; l++) {
                        const tabFields = lines[l].split("\t");
                        if (tabFields.length < 4) continue;
                        
                        // Fixed: Restored the exact positional indexes for reliable parsing
                        const geneId = tabFields[0];
                        const length = tabFields[1];
                        const count  = tabFields[2];
                        const tpm    = tabFields[3];

                        globalMatrix.lengths[geneId] = length;
                        
                        if (!globalMatrix.counts[geneId]) globalMatrix.counts[geneId] = Array(samples.length).fill(0.0);
                        if (!globalMatrix.tpms[geneId])   globalMatrix.tpms[geneId] = Array(samples.length).fill(0.0);

                        globalMatrix.counts[geneId][currentIdx] = parseFloat(count);
                        globalMatrix.tpms[geneId][currentIdx] = parseFloat(tpm);
                    }
                    resolve();
                }
            };
            worker.addEventListener('message', waitSample);
        });
    }

    // Stop timer calculation
    const endTime = performance.now();
    const elapsedTimeSec = ((endTime - startTime) / 1000).toFixed(1);

    printConsole(`\n🎉 All alignments complete! Merging expression matrices...`);
    printConsole(`⏱️ Total Processing Time: ${elapsedTimeSec} seconds.`);

    let countTsv = "Gene_ID\tLength\t" + globalMatrix.samples.join("\t") + "\n";
    let tpmTsv = "Gene_ID\tLength\t" + globalMatrix.samples.join("\t") + "\n";

    const sortedGenes = Object.keys(globalMatrix.lengths).sort();
    sortedGenes.forEach(geneId => {
        countTsv += `${geneId}\t${globalMatrix.lengths[geneId]}\t${globalMatrix.counts[geneId].join("\t")}\n`;
        tpmTsv += `${geneId}\t${globalMatrix.lengths[geneId]}\t${globalMatrix.tpms[geneId].join("\t")}\n`;
    });

    if (resultBox) {
        resultBox.textContent = `=== 📈 TPM Expression Matrix (Top 100 rows preview - Processed in ${elapsedTimeSec}s) ===\n` + tpmTsv.split("\n").slice(0, 100).join("\n");
    }

    // 🎯 入力FASTQファイル名（拡張子を除いたサンプル名: samples[0].name）を取得
    const baseName = samples.length === 1 
        ? samples[0].name 
        : `${samples[0].name}_batch_${samples.length}samples`;

    setupDownloadButton('downloadCountBtn', countTsv, `${baseName}.count.txt`);
    setupDownloadButton('downloadTpmBtn', tpmTsv, `${baseName}.tpm.txt`);
    
    // 🎯 Replaced vcfBuffer.length with a direct check on your string variable
    const vcfButtonElement = document.getElementById('downloadVcfBtn');
    if (runVariant && finalVcfContent.trim().length > 50) {
        vcfButtonElement.style.display = "inline-block";
        setupDownloadButton('downloadVcfBtn', finalVcfContent, `${baseName}.vcf`);
    }

    
    // Explicit OOM mitigation guard: Force a page refresh to clear garbage heap cache before any fresh analytics run
    runBtn.textContent = "🔄 Analysis Finished! Reload tab to run next batch";
    runBtn.style.background = "#ffc107";
    runBtn.style.color = "#212529";
    runBtn.onclick = function() { window.location.reload(); };
});

if (buildIndexBtn) {
    buildIndexBtn.addEventListener('click', (e) => {
        e.preventDefault();
        if (!selectedIndexFile || !isWasmReady) return;
        
        buildIndexBtn.disabled = true;
        buildIndexBtn.textContent = "Building Index...";
        if (runBtn) runBtn.disabled = true;
        
        const isFasta = /\.(fasta|fa|fna)$/i.test(selectedIndexFile.name);
        if (!isFasta) {
            printConsole("⚠️ Notice: Target file is already a compiled binary index layout.");
            buildIndexBtn.disabled = false;
            buildIndexBtn.textContent = "Build Index";
            return;
        }

        const userKmer = document.getElementById('kmerInput').value;
        const kmerSize = userKmer ? parseInt(userKmer, 10) : 20; 
        
        printConsole(`🛠️ Instructing background worker thread to build 2-bit binary structure (.chk / k=${kmerSize})...`);
        
        worker.postMessage({
            type: 'INITIALIZE_INDEX',
            indexFile: selectedIndexFile,
            kmerSize: kmerSize,
            isFastaReference: true,
            isBuildOnly: true 
        });
    });
}

function setupDownloadButton(btnId, content, defaultName) {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    btn.disabled = false;
    btn.removeAttribute('disabled');
    btn.style.background = "#28a745"; 
    btn.style.color = "#ffffff";
    btn.onclick = function() {
        const blob = (content instanceof Uint8Array) 
            ? new Blob([content], { type: 'application/octet-stream' })
            : new Blob([content], { type: 'text/tab-separated-values;charset=utf-8;' });
            
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.setAttribute("download", defaultName);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        printConsole(`💾 File physically saved to disk: ${defaultName}`);
    };
}
