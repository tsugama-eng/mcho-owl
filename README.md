# MCHO-OWL
**Mapping with Character-level Hash Orchestration On the Web (Lite)**

[![WebAssembly](https://img.shields.io/badge/WebAssembly-Powered-654FF0)](https://webassembly.org)
[![Client-Side](https://img.shields.io/badge/Execution-100%25%20Client--Side-brightgreen)]()
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](LICENSE)

**MCHO-OWL** is a browser-based, serverless RNA-seq quantification and variant calling workbench powered by WebAssembly. Built around **CHO-MVC**—a custom C++/Wasm k-mer mapping engine—it enables ultra-fast transcriptomics analysis and VCF generation directly in your browser without uploading sensitive sequencing data to external servers.

It also features a split-screen UI designed for side-by-side comparison with **kallisto** (via an external WebAssembly worker module; see [Kallisto Wasm Integration](#-kallisto-wasm-integration)).

---

## ✨ Key Features

* **⚡ CHO-MVC Engine (Core):** A custom C++17 k-mer mapper built on 2-bit packed DNA encoding and an open-addressing flat hash map (`SuperFastFlatMap`). Performs **transcript quantification (Counts & TPM)** and **single-pass SNP/Indel variant calling (VCF)** simultaneously.
* **🌊 Memory-Safe Streaming Pipeline:** Streams large `.fastq` / `.fastq.gz` files in 4 MB chunks directly into Wasm heap memory, preventing Out-Of-Memory (OOM) crashes in the browser.
* **🔒 Client-Side & Privacy-secure:** All computations run locally inside your browser using Web Workers and WebAssembly. Your `.fasta` and `.fastq` files never leave your machine.
* **💾 Binary Index-Compatible (`.chk`):** Build reference indexes once in the browser, export them as compact `.chk` binary files, and reload them instantly for future runs.
* **⚖️ Side-by-Side Comparison UI:** Includes a dedicated right-hand panel for benchmarking against **kallisto** (`abundance.tsv`).

---

<div id="-kallisto-wasm-integration">
  
## 🔗 Kallisto Wasm Integration

The right-hand **kallisto** panel in the UI relies on a dedicated WebAssembly worker wrapper to execute `kallisto` in the browser. 

To enable the **kallisto** engine or explore its standalone WebAssembly implementation, please refer to the companion repository maintained by our lab member:
* 👉 **[Kallisto-Wasm Repository (`kota200/Web-kallisto`)](https://github.com/kota200/Web-kallisto)**

*(Note: The core **CHO-MVC Engine** on the left panel works independently of the kallisto worker.)*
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
