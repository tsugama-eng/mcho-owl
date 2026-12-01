# MCHO-OWL
**Mapping with Character-level Hash Orchestration On the Web (Lite)**

[![WebAssembly](https://img.shields.io/badge/WebAssembly-Powered-654FF0)](https://webassembly.org)
[![Client-Side](https://img.shields.io/badge/Execution-%20Client--Side-brightgreen)]()
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

🌐 **Live Web App:**  
👉 **[https://park.itc.u-tokyo.ac.jp/lgpr/mcho-owl/](https://park.itc.u-tokyo.ac.jp/lgpr/mcho-owl/)**

<p align="center">
  <img src="mcho-owl.png" alt="MCHO-OWL Logo" width="150">
</p>

**MCHO-OWL** is a browser-based, serverless RNA-seq quantification and variant calling workbench powered by WebAssembly. Built around **CHO-MVC**—a custom C++/Wasm k-mer mapping engine—it enables ultra-fast transcriptomics analysis and VCF generation directly in your browser without uploading sensitive sequencing data to external servers.

It also features a split-screen UI designed for side-by-side comparison with **kallisto** (via an external WebAssembly worker module; see [Kallisto Wasm Integration](#kallisto-wasm-integration)).

---

## ✨ Key Features

* **🔒 Client-Side & Privacy-First:** All computations run locally inside your browser using Web Workers and WebAssembly. Your `.fasta` and `.fastq` files never leave your machine.
* **⚡ CHO-MVC Engine (Core):** A custom C++ k-mer mapper built on 2-bit packed DNA encoding and an open-addressing flat hash map (`SuperFastFlatMap`). Performs **transcript quantification (Counts & TPM)** and **single-pass SNP/Indel variant calling (VCF)** simultaneously.
* **🌊 Memory-Safe Streaming Pipeline:** Streams large `.fastq` / `.fastq.gz` files in 4 MB chunks directly into Wasm heap memory, preventing Out-Of-Memory (OOM) crashes in the browser.
* **💾 Pre-compiled Binary Index (`.chk`):** Build reference indexes once in the browser, export them as compact `.chk` binary files, and reload them instantly for future runs.
* **⚖️ Side-by-Side Comparison UI:** Includes a dedicated right-hand panel for benchmarking against **kallisto** (`abundance.tsv`).

---

<div id="kallisto-wasm-integration">

## 🔗 Kallisto Wasm Integration

The right-hand **kallisto** panel in the UI relies on a dedicated WebAssembly worker wrapper to execute `kallisto` in the browser.

To enable the **kallisto** engine or explore its standalone WebAssembly implementation, please refer to the companion repository maintained by our lab member:
* 👉 **[Kallisto-Wasm Repository (`<student-username>/<repo-name>`)](https://github.com<student-username>/<repo-name>)** *(Please update with the actual repository URL)*

*(Note: The core **CHO-MVC Engine** on the left panel works completely standalone out of the box without requiring the kallisto worker.)*

</div>

---

## 🏗️ Architecture Overview

```text
+-------------------------------------------------------------------+

|                        Browser Main Thread                        |
|  index.html & app.js (UI, Batch Queue, TSV Viewer, CSP Enforced)  |
+---------------------------------+---------------------------------+
                                  | postMessage (Zero-Copy Transfer)
         +------------------------+------------------------+
         v                                                 v
+---------------------------------+       +-------------------------+

|    CHO-MVC Worker (Included)    |       | kallisto Worker (Ext.)  |
|  - 4MB Chunked FASTQ Streaming  |       | - Provided via external |
|  - chomvc-owl.wasm (C++17)      |       |   companion repository  |
|    * 2-bit K-mer Hashing        |       | - abundance.tsv output  |
|    * Read Mapping & Coverage    |       +-------------------------+
|    * Pileup Variant Calling     |
+---------------------------------+
```

---

## 🚀 Quick Start & Local Hosting

Because MCHO-OWL uses Web Workers and multi-threaded WebAssembly (`SharedArrayBuffer`), **it must be served over HTTP/HTTPS with `Cross-Origin-Opener-Policy` (COOP) and `Cross-Origin-Embedder-Policy` (COEP) headers enabled**. Opening `index.html` directly via `file://` or using a standard static server without these headers will block Wasm thread execution.

A lightweight, zero-dependency Python server (`server.py`) with the required COOP/COEP headers pre-configured is included in this repository:

```bash
# Clone the repository
git clone https://github.com/tsugama-eng/mcho-owl.git
cd mcho-owl

# Start the COOP/COEP-enabled local server on port 8000
python3 server.py
```
Once running, open **`http://localhost:8000`** in any modern browser (Chrome, Edge, Firefox, Safari).

### Directory Structure
Ensure all required files are located in the root directory:

```text
mcho-owl/
├── index.html
├── app.js
├── chomvc_worker.js
├── chomvc-owl.js
├── chomvc-owl.wasm
├── chomvc-owl.cpp
├── library.js
└── server.py
```

---

## 🛠️ Building `chomvc-owl.wasm` from Source

If you modify `chomvc-owl.cpp`, recompile it to WebAssembly using the [Emscripten SDK (`emsdk`)](https://emscripten.org) with the following command:

```bash
emcc chomvc-owl.cpp -o chomvc-owl.js \
  -O3 \
  -s WASM=1 \
  -s ALLOW_MEMORY_GROWTH=1 \
  -s INITIAL_MEMORY=3221225472 \
  -s MAXIMUM_MEMORY=4294967296 \
  -s EXPORTED_FUNCTIONS="['_wasm_load_index_stream', '_wasm_load_fasta_stream', '_wasm_reset_quant_counters', '_run_chomvc_wasm_chunk', '_wasm_get_final_counts_tsv', '_wasm_prepare_index_export', '_wasm_pump_index_chunk', '_wasm_get_final_vcf', '_malloc', '_free']" \
  -s EXPORTED_RUNTIME_METHODS="['ccall', 'cwrap', 'UTF8ToString']" \
  --js-library library.js
```

> **Note on Memory & Build Dependencies:** Ensure `library.js` is present in the build directory. `INITIAL_MEMORY` is set to **3 GB** (`3221225472` bytes, scaling up to **4 GB** max) to accommodate large k-mer hash tables smoothly in the browser.

---

## 📖 Usage Guide

### 1. CHO-MVC Workflow (Quantification + Variant Calling)
1. **Build or Load Index:**
   * Select a reference transcript/genome `.fasta` (or `.fa.gz`) file, configure `k-mer size` (default: `21`) and `Max Occurrences` (default: `100`), and click **Build Index**.
   * *(Optional)* Download the compiled `.chk` binary index so you can reload it instantaneously in future sessions without rebuilding.
2. **Select Reads:** Choose one or more `.fastq` / `.fastq.gz` files for batch processing.
3. **Configure Variant Calling (Optional):**
   * `Min Depth`: Minimum read depth required to call a variant (default: `5`).
   * `Min Alt Ratio`: Minimum allele frequency threshold (default: `0.2`).
4. **Run Mapping:** Click **Run Mapping**. Once finished, download the expression profile (`_cho.tsv`) and variant calls (`_cho.vcf`), or inspect results directly in the built-in interactive table viewer.

### 2. kallisto Workflow (Optional Side-by-Side Benchmarking)
Once the companion kallisto WebAssembly worker is configured (see [Kallisto Wasm Integration](#-kallisto-wasm-integration)), load your `.fasta` or `.idx` reference and `.fastq` reads in the right-hand panel and click **Run Batch** to generate standard `abundance.tsv` outputs.

---

## 📄 Output Formats

* **`*_cho.tsv` (Expression Profile):**
  * `target_id`: Transcript / sequence identifier
  * `length`: Sequence length (bp)
  * `eff_length`: Effective length
  * `est_counts`: Mapped read count (with multi-mapping fractional assignment)
  * `tpm`: Transcripts Per Million
* **`*_cho.vcf` (Variant Calls - VCFv4.2):**
  * Standard VCF format containing `PASS` SNPs and small Indels (`DP`, `AD`, `AF` in `INFO` and `FORMAT` fields).

---

## 📜 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
