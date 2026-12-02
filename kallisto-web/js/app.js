import { KallistoRunner } from './kallisto-client.js';
import { MatrixBuilder } from './batch-results.mjs';

const runner = new KallistoRunner();

const $ = (id) => document.getElementById(id);
const els = Object.fromEntries([
  'progressStatus','localDataStatus','runtimeStatus','buildReferencePanel','existingReferencePanel','indexSection',
  'transcriptomeFile','transcriptomeMeta','indexFile','indexMeta','kmerSize','indexThreads','makeUnique',
  'indexCommandPreview','buildIndexButton','downloadIndexButton','cancelIndexButton','indexProgress','indexProgressLabel','indexElapsed','indexLog',
  // --- 💡 UI統合に合わせた新しいセレクタ ---
  'kallistoFastqInput', 'kallistoPairEndCheckbox', 'kallistoFileListPreview',
  // ----------------------------------------
  'quantThreads','bootstrapSamples','seed','strandedness','fragmentLengthField','fragmentSdField','singleOverhangField','fragmentLength','fragmentSd','singleOverhang',
  'quantCommandPreview','preflightMessage','runQuantButton','cancelQuantButton','quantProgress','quantProgressLabel','overallProgress','currentSample','batchProgressBar','batchStatusList','quantElapsed','quantLog',
  'resultsSection','summaryCards','matrixFiles','sampleResults','abundancePreview','analysisLog'
].map((id) => [id, $(id)]));

const state = {
  runtimeReady: false,
  generatedIndex: null,
  generatedIndexName: 'transcripts.idx',
  indexLog: [],
  quantLog: [],
  samples: [],
  batchResults: [],
  matrixOutputs: [],
  running: null,
  cancelRequested: false,
};

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'unknown size';
  const units = ['B','KB','MB','GB','TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(value >= 10 || unit === 0 ? 1 : 2)} ${units[unit]}`;
}

function selectedRadio(name) {
  return document.querySelector(`input[name="${name}"]:checked`)?.value;
}

function fileList(input) {
  return Array.from(input.files || []);
}

function fileSummary(files, emptyText) {
  if (!files.length) return emptyText;
  const total = files.reduce((sum, file) => sum + file.size, 0);
  const names = files.length <= 3 ? files.map((file) => file.name).join(', ') : `${files.slice(0, 3).map((file) => file.name).join(', ')} +${files.length - 3} more`;
  return `${files.length} file${files.length === 1 ? '' : 's'} (${formatBytes(total)}): ${names}`;
}

function setMeta(element, text, status = '') {
  if (!element) return; // 安全対策ガード
  element.textContent = text;
  element.classList.remove('is-ready', 'is-error');
  if (status) element.classList.add(status);
}

function shellQuote(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:+\-=]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

function currentReference() {
  const mode = selectedRadio('referenceMode');
  if (mode === 'build') {
    if (!state.generatedIndex) return null;
    return { name: state.generatedIndexName, blob: state.generatedIndex, source: 'generated' };
  }
  // 💡 修正：構文エラーの原因となっていた箇所を安全な取り出し方に修正しました
  const file = els.indexFile && els.indexFile.files && els.indexFile.files[0] ? els.indexFile.files[0] : null;
  return file ? { name: file.name, blob: file, source: 'selected' } : null;
}


// 💡 統合に伴い、古い動的追加UI用関数(makeFilePicker, addSample)は非推奨化
function refreshSampleNumbers() {
  state.samples.forEach((sample, index) => {
    if (!sample.title) return; // 既存コードのエラーを防止
    sample.title.textContent = `Sample ${index + 1}`;
    sample.removeButton.disabled = Boolean(state.running) || state.samples.length === 1;
  });
}

// 💡 変更：CHO-MVC仕様の複数ファイル一括選択から内部データ構造へと変換するコアロジック
function handleKallistoBatchFiles() {
  const files = Array.from(els.kallistoFastqInput.files || []);
  const isPaired = els.kallistoPairEndCheckbox.checked;
  
  state.samples = []; // 状態を初期化
  
  if (files.length === 0) {
    els.kallistoFileListPreview.style.display = 'none';
    updateControls();
    return;
  }

  let previewHtml = '<strong>Detected Samples for Processing:</strong><ul style="margin: 5px 0 0 0; padding-left: 20px;">';

  if (isPaired) {
    // 【Paired-End】ファイル名から R1 と R2 をマッチング
    const r1Files = files.filter(f => f.name.includes('_R1_') || f.name.includes('_1.f') || f.name.includes('_1.q'));
    const r2Files = files.filter(f => f.name.includes('_R2_') || f.name.includes('_2.f') || f.name.includes('_2.q'));

    r1Files.sort((a, b) => a.name.localeCompare(b.name));

    r1Files.forEach((r1File) => {
      // サンプルベース名を抽出 (例: SampleA_R1.fastq -> SampleA)
      const sampleName = r1File.name.replace(/(_R1_|_1\.)[^.]+$/, '');
      // 前方一致するR2ファイルを検索
      const r2File = r2Files.find(f => f.name.includes(sampleName));

      if (r2File) {
        // C++(Wasm)のバッチ処理エンジンが要求するインターフェースに合わせてモックオブジェクトを作成
        state.samples.push({
          nameInput: { value: sampleName },
          name: sampleName,
          mode: 'paired',
          r1Input: { files: [r1File] }, 
          r2Input: { files: [r2File] },
          singleInput: { files: [] }
        });
        previewHtml += `<li>📦 <strong>${sampleName}</strong> <span style="color:#666;">(Paired-end)</span><br>↳ R1: ${r1File.name}<br>↳ R2: ${r2File.name}</li>`;
      }
    });
  } else {
    // 【Single-End】1ファイル ＝ 1サンプルとして個別登録
    files.sort((a, b) => a.name.localeCompare(b.name));
    files.forEach((file) => {
      const sampleName = file.name.replace(/\.[^.]+$/, ''); // 拡張子を除去
      state.samples.push({
        nameInput: { value: sampleName },
        name: sampleName,
        mode: 'single',
        r1Input: { files: [] },
        r2Input: { files: [] },
        singleInput: { files: [file] }
      });
      previewHtml += `<li>📄 <strong>${sampleName}</strong> <span style="color:#666;">(Single-end: ${file.name})</span></li>`;
    });
  }

  previewHtml += '</ul>';
  els.kallistoFileListPreview.innerHTML = previewHtml;
  els.kallistoFileListPreview.style.display = 'block';

  updateControls();
}

// 💡 変更：内部のモック構造からリード群を正常抽出できるよう適応
function getReadSamples() {
  const isPaired = els.kallistoPairEndCheckbox.checked;
  const mode = isPaired ? 'paired' : 'single';
  
  return state.samples.map((sample) => {
    const name = sample.nameInput.value.trim();
    if (mode === 'paired') {
      const r1 = Array.from(sample.r1Input.files || []);
      const r2 = Array.from(sample.r2Input.files || []);
      return { name, mode, r1, r2, valid: r1.length > 0 && r1.length === r2.length, ui: sample };
    }
    const single = Array.from(sample.singleInput.files || []);
    return { name, mode, single, valid: single.length > 0, ui: sample };
  });
}

// ○ 修正後：171行目〜178行目を以下に差し替え
function buildIndexArgs() {
  // 1ファイル目を安全かつ確実に抽出します
  const fasta = (els.transcriptomeFile && els.transcriptomeFile.files && els.transcriptomeFile.files.length > 0) 
    ? els.transcriptomeFile.files[0] 
    : null;
    
  if (!fasta) return [];
  const args = ['index', '-i', '/output/transcripts.idx', '-k', String(els.kmerSize.value || 31), '-t', String(els.indexThreads.value || 1)];
  if (els.makeUnique.checked) args.push('--make-unique');
  args.push(`/input/${fasta.name.replace(/[\\/]/g, '_').replace(/[^A-Za-z0-9._+\-]/g, '_')}`);
  return args;
}


function buildQuantArgs(reads = getReadSamples()[0], sampleIndex = 0) {
  if (!reads) return []; // サンプルが未選択時のエラー防止
  const outputDir = `/output/sample_${sampleIndex + 1}`;
  const args = [
    'quant', '-i', '/reference/reference.idx', '-o', outputDir, '--plaintext',
    '-t', String(els.quantThreads.value || 1),
    '-b', String(els.bootstrapSamples.value || 0),
    '--seed', String(els.seed.value || 42),
  ];

  if (els.strandedness.value === 'fr') args.push('--fr-stranded');
  if (els.strandedness.value === 'rf') args.push('--rf-stranded');

  if (reads.mode === 'single') {
    args.push('--single', '-l', String(els.fragmentLength.value || 200), '-s', String(els.fragmentSd.value || 20));
    if (els.singleOverhang.checked) args.push('--single-overhang');
    reads.single.forEach((file, i) => args.push(`/reads/read_${i + 1}_${sanitizeName(file.name)}`));
  } else {
    reads.r1.forEach((file, i) => {
      args.push(`/reads/R1_${i + 1}_${sanitizeName(file.name)}`);
      args.push(`/reads/R2_${i + 1}_${sanitizeName(reads.r2[i]?.name || `read2_${i + 1}.fastq`)}`);
    });
  }
  return args;
}

function sanitizeName(name) {
  return String(name).replace(/[\\/]/g, '_').replace(/[^A-Za-z0-9._+\-]/g, '_');
}

function updatePreviews() {
  const indexArgs = buildIndexArgs();
  els.indexCommandPreview.textContent = indexArgs.length ? `kallisto ${indexArgs.map(shellQuote).join(' ')}` : 'kallisto index -i transcripts.idx transcripts.fasta.gz';
  const quantArgs = buildQuantArgs();
  els.quantCommandPreview.textContent = quantArgs.length ? `kallisto ${quantArgs.map(shellQuote).join(' ')}` : 'kallisto quant -i reference.idx -o /output/sample_1';
}

function updateReadPanels() {
  const single = !els.kallistoPairEndCheckbox.checked;
  els.fragmentLengthField.hidden = !single;
  els.fragmentSdField.hidden = !single;
  els.singleOverhangField.hidden = !single;
}

function updateReferencePanels() {
  const mode = selectedRadio('referenceMode');
  const isBuild = (mode === 'build');
  
  // HTML要素が存在する場合のみ安全に表示・非表示をトグルします
  if (els.buildReferencePanel) {
    els.buildReferencePanel.style.display = isBuild ? 'block' : 'none';
  }
  if (els.existingReferencePanel) {
    els.existingReferencePanel.style.display = isBuild ? 'none' : 'block';
  }
  if (els.indexSection) {
    els.indexSection.style.display = isBuild ? 'block' : 'none';
  }
}

function updateFileMeta() {
  const fasta = els.transcriptomeFile && els.transcriptomeFile.files && els.transcriptomeFile.files[0] ? els.transcriptomeFile.files[0] : null;
  setMeta(els.transcriptomeMeta, fasta ? `${fasta.name} (${formatBytes(fasta.size)})` : 'No transcriptome selected.', fasta ? 'is-ready' : '');
  
  const idx = els.indexFile && els.indexFile.files && els.indexFile.files[0] ? els.indexFile.files[0] : null;
  setMeta(els.indexMeta, idx ? `${idx.name} (${formatBytes(idx.size)})` : 'No index selected.', idx ? 'is-ready' : '');
}

function updateLocalStatus() {
  const ref = currentReference();
  const samples = getReadSamples();
  const pieces = [];
  if (ref) pieces.push(`Reference ready (${formatBytes(ref.blob.size)})`);
  const ready = samples.filter((sample) => sample.valid).length;
  if (ready) pieces.push(`${ready} / ${samples.length} sample${samples.length === 1 ? '' : 's'} ready`);
  els.localDataStatus.textContent = pieces.length ? pieces.join(' | ') : 'No usable reference/read combination yet';
}

function validateIndex() {
  const fasta = els.transcriptomeFile && els.transcriptomeFile.files ? els.transcriptomeFile.files[0] : null;
  const k = Number(els.kmerSize.value);
  const threads = Number(els.indexThreads.value);
  return Boolean(state.runtimeReady && fasta && Number.isInteger(k) && k >= 1 && k <= 31 && k % 2 === 1 && Number.isInteger(threads) && threads >= 1 && threads <= 8);
}

async function readFastqPrefix(file, maxChars = 262144) {
  if (!file || file.size === 0) throw new Error(`FASTQ file is empty: ${file?.name || 'unknown file'}`);
  const isGzip = /\.gz$/i.test(file.name || '');
  if (!isGzip) return file.slice(0, maxChars).text();
  if (typeof DecompressionStream === 'undefined') return null;
  try {
    const reader = file.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (text.length < maxChars) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if ((text.match(/\n/g) || []).length >= 16) break;
    }
    try { await reader.cancel(); } catch (_) {}
    return text;
  } catch (_) {
    return null;
  }
}

async function validateFastqFile(file, label) {
  const prefix = await readFastqPrefix(file);
  if (prefix == null) return;
  const lines = prefix.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  if (lines.length && lines[lines.length - 1] !== '') lines.pop();
  const completeRecords = Math.min(4, Math.floor(lines.length / 4));
  if (completeRecords < 1) {
    throw new Error(`${label}: ${file.name} does not contain a complete FASTQ record.`);
  }
  for (let record = 0; record < completeRecords; record += 1) {
    const i = record * 4;
    const header = lines[i] || '';
    const sequence = lines[i + 1] || '';
    const plus = lines[i + 2] || '';
    const quality = lines[i + 3] || '';
    if (!header.startsWith('@')) {
      throw new Error(`${label}: ${file.name}, record ${record + 1}: FASTQ header must start with @.`);
    }
    if (!plus.startsWith('+')) {
      throw new Error(`${label}: ${file.name}, record ${record + 1}: FASTQ third line must start with +.`);
    }
    if (!sequence.length) {
      throw new Error(`${label}: ${file.name}, record ${record + 1}: sequence is empty.`);
    }
    if (sequence.length !== quality.length) {
      throw new Error(
        `${label}: ${file.name}, record ${record + 1}: sequence length (${sequence.length}) ` +
        `does not match quality length (${quality.length}). The FASTQ file is malformed.`
      );
    }
  }
}

async function preflightFastqFiles(samples = getReadSamples()) {
  for (const sample of samples) {
    if (sample.mode === 'single') {
      for (let i = 0; i < sample.single.length; i += 1) {
        await validateFastqFile(sample.single[i], `${sample.name}, Read ${i + 1}`);
      }
      continue;
    }
    for (let i = 0; i < sample.r1.length; i += 1) {
      await validateFastqFile(sample.r1[i], `${sample.name}, R1 pair ${i + 1}`);
      await validateFastqFile(sample.r2[i], `${sample.name}, R2 pair ${i + 1}`);
    }
  }
}

function validateQuant() {
  const ref = currentReference();
  const samples = getReadSamples();
  const threads = Number(els.quantThreads.value);
  if (!state.runtimeReady) return { ok: false, message: 'kallisto WebAssembly runtime is not installed or not reachable.' };
  if (!ref) return { ok: false, message: selectedRadio('referenceMode') === 'build' ? 'Build the kallisto index first.' : 'Select an existing kallisto index.' };
  if (!samples.length) return { ok: false, message: 'Please select FASTQ files to analyze.' };
  
  const names = new Set();
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (!sample.name) return { ok: false, message: `Sample ${i + 1} name must not be empty.` };
    if (names.has(sample.name)) return { ok: false, message: `Duplicate sample name detected: ${sample.name}.` };
    names.add(sample.name);
    if (!sample.valid) {
      return { ok: false, message: sample.mode === 'paired'
        ? `${sample.name}: select matching R1 and R2 FASTQ files.`
        : `${sample.name}: select at least one single-end FASTQ file.` };
    }
  }
  if (!Number.isInteger(threads) || threads < 1 || threads > 8) return { ok: false, message: 'Threads must be an integer from 1 to 8.' };
  if (samples[0] && samples[0].mode === 'single') {
    if (!(Number(els.fragmentLength.value) > 0) || !(Number(els.fragmentSd.value) > 0)) return { ok: false, message: 'Single-end mode requires positive fragment length and SD values.' };
  }
  return { ok: true, message: `Ready. ${samples.length} sample${samples.length === 1 ? '' : 's'} will run sequentially.` };
}

function updateControls() {
  updateReferencePanels();
  updateReadPanels();
  updateFileMeta();
  updatePreviews();
  updateLocalStatus();

  if (els.buildIndexButton) {
    els.buildIndexButton.disabled = !validateIndex() || Boolean(state.running);
  }
  
  if (els.downloadIndexButton) {
    els.downloadIndexButton.disabled = !state.generatedIndex || Boolean(state.running);
  }

  const quant = validateQuant();
  if (els.runQuantButton) {
    els.runQuantButton.disabled = !quant.ok || Boolean(state.running);
  }
  
  if (els.preflightMessage) {
    els.preflightMessage.textContent = quant.message;
    els.preflightMessage.className = quant.ok ? 'callout-success' : 'callout-warning';
  }
}

function startTimer(element) {
  const started = performance.now();
  element.textContent = '0 sec';
  const id = window.setInterval(() => {
    const seconds = Math.round((performance.now() - started) / 1000);
    element.textContent = `${seconds} sec`;
  }, 500);
  return { started, stop: () => { clearInterval(id); const seconds = Math.round((performance.now() - started) / 1000); element.textContent = `${seconds} sec`; return seconds; } };
}

function appendLog(target, lines, prefix = '') {
  target.hidden = false;
  for (const line of lines) {
    target.textContent += `${prefix}${line}\n`;
  }
  target.scrollTop = target.scrollHeight;
}

function resetProgress(element, label, text) {
  element.hidden = false;
  element.classList.remove('is-complete','is-error');
  element.classList.add('is-running');
  label.textContent = text;
}

function finishProgress(element, label, text, error = false) {
  element.classList.remove('is-running');
  element.classList.add(error ? 'is-error' : 'is-complete');
  label.textContent = text;
}

function blobFromOutput(output, type = 'application/octet-stream') {
  return new Blob([output.buffer], { type });
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function outputByName(name, sampleResult = state.batchResults) {
  return sampleResult?.outputs.find((file) => file.name === name);
}

function parseJsonOutput(name, sampleResult = state.batchResults) {
  const output = outputByName(name, sampleResult);
  if (!output) return null;
  try { return JSON.parse(new TextDecoder().decode(output.buffer)); } catch (_) { return null; }
}

function sanitizeDownloadName(name, fallback = 'sample') {
  let cleaned = String(name || fallback)
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '_')
    .replace(/[. ]+$/g, '')
    .slice(0, 120);
  if (!cleaned || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(cleaned)) cleaned = `_${cleaned || fallback}`;
  return cleaned;
}

function renderAbundancePreview() {
  const output = outputByName('abundance.tsv');
  if (!output) {
    els.abundancePreview.innerHTML = '<p class="muted">No abundance.tsv output.</p>';
    return;
  }
  const text = new TextDecoder().decode(output.buffer);
  const rows = text.trim().split(/\r?\n/).slice(0, 21).map((line) => line.split('\t'));
  if (!rows.length) return;
  const [header, ...body] = rows;
  const table = document.createElement('table');
  table.className = 'preview-table';
  const thead = document.createElement('thead');
  const trh = document.createElement('tr');
  header.forEach((value) => { const th = document.createElement('th'); th.textContent = value; trh.appendChild(th); });
  thead.appendChild(trh); table.appendChild(thead);
  const tbody = document.createElement('tbody');
  body.forEach((row) => {
    const tr = document.createElement('tr');
    row.forEach((value) => { const td = document.createElement('td'); td.textContent = value; tr.appendChild(td); });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  const viewport = document.createElement('div');
  viewport.className = 'table-viewport'; viewport.appendChild(table);
  els.abundancePreview.replaceChildren(viewport);
  if (text.trim().split(/\r?\n/).length > 21) {
    const note = document.createElement('p'); note.className = 'small-note'; note.textContent = 'Showing the first 20 transcripts. Download abundance.tsv for the complete table.'; els.abundancePreview.appendChild(note);
  }
}

function renderResults(runtimeSeconds) {
  els.resultsSection.hidden = false;
  const runInfos = state.batchResults.map((sample) => parseJsonOutput('run_info.json', sample));
  const perfReports = state.batchResults.map((sample) => parseJsonOutput('browser_performance.json', sample));
  const processed = runInfos.reduce((sum, info) => sum + (Number(info?.n_processed) || 0), 0);
  const pseudoaligned = runInfos.reduce((sum, info) => sum + (Number(info?.n_pseudoaligned) || 0), 0);
  const pseudoSec = perfReports.reduce((sum, perf) => sum + (Number(perf?.fastq_processing_pseudoalignment_sec) || 0), 0);
  const throughput = pseudoSec > 0 ? `${Math.round(processed / pseudoSec).toLocaleString()} reads/s` : 'See performance files';
  const cards = [
    ['Batch runtime', `${runtimeSeconds} sec`],
    ['Samples completed', String(state.batchResults.length)],
    ['Combined pseudoalign speed', throughput],
    ['Processed reads', processed.toLocaleString()],
    ['Pseudoaligned', pseudoaligned.toLocaleString()]
  ];
  els.summaryCards.replaceChildren(...cards.map(([label, value]) => {
    const div = document.createElement('div'); div.className = 'summary-card';
    const strong = document.createElement('strong'); strong.textContent = value;
    const span = document.createElement('span'); span.textContent = label;
    div.append(strong, span); return div;
  }));

  els.matrixFiles.replaceChildren(...state.matrixOutputs.map((output) => {
    const card = document.createElement('div'); card.className = 'result-file-card';
    const h = document.createElement('h4'); h.textContent = output.name;
    const p = document.createElement('p'); p.textContent = formatBytes(output.blob.size);
    const b = document.createElement('button'); b.type = 'button'; b.className = 'download-button'; b.textContent = `Download ${output.name}`;
    b.addEventListener('click', () => downloadBlob(output.blob, output.name));
    card.append(h,p,b); return card;
  }));

  els.sampleResults.replaceChildren(...state.batchResults.map((sample) => {
    const card = document.createElement('article');
    card.className = 'sample-result-card';
    const head = document.createElement('div');
    head.className = 'sample-result-head';
    const h = document.createElement('h4'); h.textContent = sample.name;
    const status = document.createElement('strong'); status.className = 'status-completed'; status.textContent = '✓ Completed';
    head.append(h, status);
    const downloads = document.createElement('div'); downloads.className = 'sample-result-downloads';
    for (const output of sample.outputs) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'download-button'; button.textContent = `Download ${output.name}`;
      const mime = output.name.endsWith('.json') ? 'application/json' : 'text/tab-separated-values';
      button.addEventListener('click', () => downloadBlob(
        blobFromOutput(output, mime),
        `${sanitizeDownloadName(sample.name)}_${output.name}`
      ));
      downloads.appendChild(button);
    }
    card.append(head, downloads);
    return card;
  }));
  renderAbundancePreview();
  els.analysisLog.textContent = state.quantLog.join('\n');
  els.resultsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function buildIndex() {
  const fasta = els.transcriptomeFile && els.transcriptomeFile.files ? els.transcriptomeFile.files[0] : null;
  if (!fasta || !validateIndex()) return;
  state.running = 'index';
  state.indexLog = [];
  els.indexLog.textContent = '';
  els.progressStatus.textContent = 'Building kallisto index';
  resetProgress(els.indexProgress, els.indexProgressLabel, 'Building kallisto index locally...');
  const timer = startTimer(els.indexElapsed);
  els.cancelIndexButton.disabled = false;
  updateControls();

  const mountedName = sanitizeName(fasta.name);
  const args = buildIndexArgs();
  args[args.length - 1] = `/input/${mountedName}`;

  try {
    const result = await runner.run({
      args,
      inputs: [{ name: mountedName, blob: fasta }],
      outputPaths: ['/output/transcripts.idx'],
    }, (event) => {
      if (event.type === 'stdout') { state.indexLog.push(event.line); appendLog(els.indexLog, [event.line]); }
      if (event.type === 'stderr') { state.indexLog.push(event.line); appendLog(els.indexLog, [event.line], '[stderr] '); }
      if (event.type === 'status') els.indexProgressLabel.textContent = event.message;
    });
    const indexOutput = result.outputs.find((file) => file.name === 'transcripts.idx');
    if (!indexOutput) throw new Error('kallisto did not produce transcripts.idx.');
    state.generatedIndex = blobFromOutput(indexOutput);
    state.generatedIndexName = `${fasta.name.replace(/\.(fa|fasta|fna)(\.gz)?$/i, '') || 'transcripts'}.idx`;
    timer.stop();
    finishProgress(els.indexProgress, els.indexProgressLabel, `Index ready (${formatBytes(state.generatedIndex.size)})`);
    els.progressStatus.textContent = 'Index ready';
    appendLog(els.indexLog, [`Generated ${state.generatedIndexName} (${formatBytes(state.generatedIndex.size)})`], '[web] ');
  } catch (error) {
    timer.stop();
    finishProgress(els.indexProgress, els.indexProgressLabel, 'Index build failed', true);
    els.progressStatus.textContent = 'Index build failed';
    appendLog(els.indexLog, [error.message || String(error)], '[error] ');
  } finally {
    state.running = null;
    els.cancelIndexButton.disabled = true;
    updateControls();
  }
}

function buildQuantInputs(reads) {
  const inputs = [];
  if (reads.mode === 'single') {
    reads.single.forEach((file, i) => inputs.push({ name: `read_${i + 1}_${sanitizeName(file.name)}`, blob: file }));
  } else {
    reads.r1.forEach((file, i) => {
      inputs.push({ name: `R1_${i + 1}_${sanitizeName(file.name)}`, blob: file });
      inputs.push({ name: `R2_${i + 1}_${sanitizeName(reads.r2[i].name)}`, blob: reads.r2[i] });
    });
  }
  return inputs;
}

function renderBatchProgress(samples, statuses, completed, currentName = '—') {
  if (els.overallProgress) els.overallProgress.textContent = `Overall progress: ${completed} / ${samples.length}`;
  if (els.currentSample) els.currentSample.textContent = `Current sample: ${currentName}`;
  if (els.batchProgressBar) els.batchProgressBar.style.width = `${samples.length ? (completed / samples.length) * 100 : 0}%`;
  if (els.batchStatusList) {
    els.batchStatusList.replaceChildren(...samples.map((sample, index) => {
      const row = document.createElement('div'); row.className = 'batch-status-row';
      const name = document.createElement('strong'); name.textContent = sample.name;
      const value = document.createElement('span');
      const status = statuses[index] || 'Waiting';
      value.textContent = status === 'Completed' ? '✓ Completed' : status;
      if (status === 'Completed') value.className = 'status-completed';
      else if (status === 'Failed') value.className = 'status-failed';
      else if (status !== 'Waiting') value.className = 'status-running';
      row.append(name, value); return row;
    }));
  }
}

async function runQuant() {
  const validation = validateQuant();
  if (!validation.ok) return;
  const reference = currentReference();
  state.running = 'quant';
  state.cancelRequested = false;
  state.quantLog = [];
  state.batchResults = [];
  state.matrixOutputs = [];
  els.quantLog.textContent = '';
  els.resultsSection.hidden = true;
  els.progressStatus.textContent = 'Running kallisto quant';
  resetProgress(els.quantProgress, els.quantProgressLabel, 'Running kallisto quant locally...');
  const timer = startTimer(els.quantElapsed);
  els.cancelQuantButton.disabled = false;
  const samples = getReadSamples();
  const statuses = samples.map(() => 'Waiting');
  let completed = 0;
  let matrixBuilder = new MatrixBuilder();
  renderBatchProgress(samples, statuses, completed);
  updateControls();

  try {
    els.quantProgressLabel.textContent = 'Checking FASTQ structure locally...';
    await preflightFastqFiles(samples);
    els.quantProgressLabel.textContent = 'Running batch quantification locally...';
    await runner.runBatch({
      reference: { name: 'reference.idx', blob: reference.blob },
      samples: samples.map((sample, index) => {
        const outputDir = `/output/sample_${index + 1}`;
        return {
          name: sample.name,
          args: buildQuantArgs(sample, index),
          inputs: buildQuantInputs(sample),
          outputDir,
          outputPaths: [`${outputDir}/abundance.tsv`, `${outputDir}/run_info.json`],
        };
      }),
    }, (event) => {
      const samplePrefix = event.sample ? `[${event.sample}] ` : '';
      if (event.type === 'stdout') { state.quantLog.push(`${samplePrefix}${event.line}`); appendLog(els.quantLog, [event.line], samplePrefix); }
      if (event.type === 'stderr') { state.quantLog.push(`${samplePrefix}[stderr] ${event.line}`); appendLog(els.quantLog, [event.line], `${samplePrefix}[stderr] `); }
      if (event.type === 'status') {
        els.quantProgressLabel.textContent = event.message;
        if (Number.isInteger(event.sampleIndex) && event.stage) {
          statuses[event.sampleIndex] = event.stage;
          renderBatchProgress(samples, statuses, completed, samples[event.sampleIndex].name);
        }
      }
      if (event.type === 'sample-result') {
        const sampleResult = { name: samples[event.sampleIndex].name, outputs: event.result.outputs };
        const abundance = outputByName('abundance.tsv', sampleResult);
        if (!abundance) throw new Error(`${sampleResult.name}: abundance.tsv was not returned.`);
        try {
          matrixBuilder.addSample(sampleResult.name, abundance.buffer);
        } catch (error) {
          throw new Error(`Failed sample: ${sampleResult.name}\n${error?.message || String(error)}`);
        }
        state.batchResults[event.sampleIndex] = sampleResult;
        statuses[event.sampleIndex] = 'Completed';
        completed += 1;
        renderBatchProgress(samples, statuses, completed, sampleResult.name);
      }
    });
    state.batchResults = state.batchResults.filter(Boolean);
    const matrices = matrixBuilder.toMatrices();
    state.matrixOutputs = [
      { name: 'est_counts_matrix.tsv', blob: new Blob([matrices.counts], { type: 'text/tab-separated-values' }) },
      { name: 'tpm_matrix.tsv', blob: new Blob([matrices.tpm], { type: 'text/tab-separated-values' }) },
    ];
    matrixBuilder.release();
    matrixBuilder = null;
    const seconds = timer.stop();
    renderBatchProgress(samples, statuses, completed);
    finishProgress(els.quantProgress, els.quantProgressLabel, 'Batch quantification complete');
    els.progressStatus.textContent = 'Batch quantification complete';
    renderResults(seconds);
  } catch (error) {
    if (state.cancelRequested) {
      if (matrixBuilder) matrixBuilder.release();
      matrixBuilder = null;
      timer.stop();
      finishProgress(els.quantProgress, els.quantProgressLabel, 'Quantification stopped', true);
      els.progressStatus.textContent = 'Stopped';
      return;
    }
    const matchResult = String(error?.message || error).match(/Failed sample:\s*([^\n]+)/);
    const failedName = matchResult ? matchResult[1] : null;
    if (failedName) {
      const failedIndex = samples.findIndex((sample) => sample.name === failedName);
      if (failedIndex >= 0) statuses[failedIndex] = 'Failed';
    }
    renderBatchProgress(samples, statuses, completed, failedName || '—');
    if (matrixBuilder) matrixBuilder.release();
    matrixBuilder = null;
    timer.stop();
    finishProgress(els.quantProgress, els.quantProgressLabel, failedName ? `Failed sample: ${failedName}` : 'Quantification failed', true);
    els.progressStatus.textContent = failedName ? `Failed sample: ${failedName}` : 'Quantification failed';
    appendLog(els.quantLog, [error.message || String(error)], '[error] ');
  } finally {
    state.running = null;
    els.cancelQuantButton.disabled = true;
    updateControls();
  }
}

async function initRuntime() {
  const result = await runner.checkRuntime();
  const isolationReady = window.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined';
  state.runtimeReady = Boolean(result.ready && isolationReady);
  if (state.runtimeReady) {
    els.runtimeStatus.textContent = 'kallisto v10 WASM64 ready | SIMD128 + LTO + zlib-ng | pthread enabled';
  } else if (result.ready && !isolationReady) {
    els.runtimeStatus.textContent = 'WASM found, but cross-origin isolation is missing (COOP/COEP required)';
  } else {
    els.runtimeStatus.textContent = result.error ? `WASM64 runtime unavailable: ${result.error}` : 'WASM runtime not built yet — see README/build-wasm.sh';
  }
  updateControls();
}

// =================================================================
// 💡 修正・確定版：ラジオボタンのトグルとファイル選択を確実に同期する
// =================================================================
window.addEventListener('DOMContentLoaded', () => {
  els.transcriptomeFile = $('transcriptomeFile');
  els.indexFile = $('indexFile');
  els.kmerSize = $('kmerSize');
  els.indexThreads = $('indexThreads');
  els.makeUnique = $('makeUnique');
  els.kallistoFastqInput = $('kallistoFastqInput');
  els.kallistoPairEndCheckbox = $('kallistoPairEndCheckbox');
  els.buildIndexButton = $('buildIndexButton');
  els.downloadIndexButton = $('downloadIndexButton');
  els.cancelIndexButton = $('cancelIndexButton');
  els.runQuantButton = $('runQuantButton');
  els.cancelQuantButton = $('cancelQuantButton');

  // 💡 【重要】ラジオボタン（Modeの切り替え）を監視するイベントリスナー
  document.querySelectorAll('input[name="referenceMode"]').forEach(radio => {
    radio.addEventListener('change', () => {
      updateReferencePanels();
      updateControls();
    });
  });

  // メイン入力欄のイベント監視（ファイルが指定されたら即座にコントロールを更新）
  const mainInputs = [
    els.transcriptomeFile,
    els.indexFile,
    els.kmerSize,
    els.indexThreads,
    els.makeUnique,
    els.kallistoFastqInput,
    els.kallistoPairEndCheckbox
  ];

  mainInputs.forEach(input => {
    if (input) {
      input.addEventListener('change', () => {
        if (input === els.transcriptomeFile) {
          state.generatedIndex = null;
          state.generatedIndexName = 'transcripts.idx';
        }
        updateControls();
      });
      input.addEventListener('input', updateControls);
    }
  });

  if (els.kallistoFastqInput) {
    els.kallistoFastqInput.addEventListener('change', handleKallistoBatchFiles);
  }
  if (els.kallistoPairEndCheckbox) {
    els.kallistoPairEndCheckbox.addEventListener('change', handleKallistoBatchFiles);
  }

  if (els.buildIndexButton) {
    els.buildIndexButton.addEventListener('click', buildIndex);
  }
  if (els.downloadIndexButton) {
    els.downloadIndexButton.addEventListener('click', () => {
      if (state.generatedIndex) downloadBlob(state.generatedIndex, state.generatedIndexName);
    });
  }
  if (els.cancelIndexButton) {
    els.cancelIndexButton.addEventListener('click', () => {
      if (runner.cancel()) {
        state.running = null;
        finishProgress(els.indexProgress, els.indexProgressLabel, 'Index build stopped', true);
        els.progressStatus.textContent = 'Stopped';
        appendLog(els.indexLog, ['Stopped by user.'], '[web] ');
        updateControls();
      }
    });
  }
  if (els.runQuantButton) {
    els.runQuantButton.addEventListener('click', runQuant);
  }
  if (els.cancelQuantButton) {
    els.cancelQuantButton.addEventListener('click', () => {
      if (runner.cancel()) {
        state.cancelRequested = true;
        finishProgress(els.quantProgress, els.quantProgressLabel, 'Quantification stopped', true);
        els.progressStatus.textContent = 'Stopped';
        appendLog(els.quantLog, ['Stopped by user.'], '[web] ');
        updateControls();
      }
    });
  }

  // 初期読み込み時のレイアウトとコントロール状態の初期化
  updateReferencePanels();
  initRuntime();
});
