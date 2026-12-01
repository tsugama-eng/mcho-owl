#include <iostream>
#include <fstream>
#include <string>
#include <vector>
#include <algorithm>
#include <iomanip>
#include <cctype>
#include <unistd.h> 
#include <unordered_map>
#include <cmath>
#include <cstdint>  
#include <utility>  
#include <memory>   
#include <sstream>  
#include <map>          
#include <cstring>
#include <emscripten.h>
#include <tuple>

// 1スレッド環境用のOpenMPモック
inline int omp_get_max_threads() { return 1; }
inline int omp_get_thread_num() { return 0; }
inline void omp_set_num_threads(int n) {}

extern "C" {
    extern void js_vcf_line_callback(const char* line);
    extern void js_protein_line_callback(const char* line);
}

// ⭕ Wasm環境最適化版：ストリームの一括バッファリングクラス
class JSVcfStream {
private:
    std::stringstream buffer;
public:
    template<typename T>
    JSVcfStream& operator<<(const T& val) {
        buffer << val;
        if (buffer.tellp() > 4096) {
            js_vcf_line_callback(buffer.str().c_str());
            buffer.str(""); buffer.clear();
        }
        return *this;
    }
    void flush() {
        if (!buffer.str().empty()) {
            js_vcf_line_callback(buffer.str().c_str());
            buffer.str(""); buffer.clear();
        }
    }
};

class JSProteinStream {
private:
    std::stringstream buffer;
public:
    template<typename T>
    JSProteinStream& operator<<(const T& val) {
        buffer << val;
        // 💡 64KB 溜まるごとにJSへ一括送信（Context Switch を激減させます）
        if (buffer.tellp() > 65536) {
            js_protein_line_callback(buffer.str().c_str());
            buffer.str(""); buffer.clear();
        }
        return *this;
    }
    void flush() {
        if (!buffer.str().empty()) {
            js_protein_line_callback(buffer.str().c_str());
            buffer.str(""); buffer.clear();
        }
    }
};


// Fast 2-bit base conversion
inline uint8_t char_to_2bit(char b) {
    switch (b) {
        case 'A': return 0;
        case 'C': return 1;
        case 'G': return 2;
        case 'T': return 3;
        default:  return 0;
    }
}

inline char bit_to_char(uint8_t b) {
    switch (b & 0x03) {
        case 0: return 'A';
        case 1: return 'C';
        case 2: return 'G';
        case 3: return 'T';
        default: return 'A';
    }
}

inline uint8_t char_to_murphy10(char aa) {
    switch (std::toupper(aa)) {
        case 'L': case 'V': case 'I': case 'M': return 0;
        case 'C':                               return 1;
        case 'A':                               return 2;
        case 'G':                               return 3;
        case 'S': case 'T':                     return 4;
        case 'P':                               return 5;
        case 'F': case 'Y': case 'W':           return 6;
        case 'E': case 'D': case 'K': case 'Q': return 7;
        case 'R':                               return 8;
        case 'H': case 'N':                     return 9;
        default:                                return 0;
    }
}

uint64_t pack_initial_kmer(const std::vector<uint8_t>& seq_2bit, size_t start, size_t length, bool is_protein = false) {
    uint64_t packed = 0;
    size_t shift_val = is_protein ? 4 : 2;
    for (size_t i = 0; i < length; ++i) {
        packed = (packed << shift_val) | seq_2bit[start + i];
    }
    return packed;
}

std::vector<uint8_t> reverse_complement_2bit(const std::vector<uint8_t>& seq_2bit) {
    size_t len = seq_2bit.size();
    std::vector<uint8_t> rc(len);
    for (size_t i = 0; i < len; ++i) {
        rc[i] = seq_2bit[len - 1 - i] ^ 3;
    }
    return rc;
}

struct PairReadData {
    std::string id;
    std::vector<uint8_t> r1_seq_2bit;  
    std::string r1_raw_seq;
    std::string r1_raw_qual;
    bool r1_is_mapped = false;
    int32_t r1_mapped_pos = -1;
    uint16_t r1_sam_flag = 4; 
    uint32_t mapped_gene_id = 0;
};

struct DetectedVariant {
    uint32_t gene_id;  
    uint32_t pos;      
    std::string ref_str;
    std::string alt_str;
    double weight;
};

std::unordered_map<std::string, double> global_variant_counts;
std::vector<std::string> gene_names;
std::vector<std::vector<uint8_t>> gene_seqs_2bit;
uint64_t kmer_mask;

struct FlatMatchInfo {
    uint32_t gene_id;
    uint32_t pos;
};

struct FlatMapBucket {
    uint64_t key = 0xFFFFFFFFFFFFFFFFULL; 
    uint32_t offset = 0; 
    uint32_t size = 0;   
};

std::vector<FlatMatchInfo> global_match_pool; 

class SuperFastFlatMap {
private:
    std::vector<FlatMapBucket> table;
    size_t num_buckets;

    inline size_t hash_func(uint64_t key) const {
        key ^= (key >> 30);
        key *= 0xbf58476d1ce4e5b9ULL;
        key ^= (key >> 27);
        return key;
    }

public:
    void resize(size_t expected_elements) {
        num_buckets = static_cast<size_t>(expected_elements * 1.2);
        if (num_buckets == 0) num_buckets = 1;
        table.assign(num_buckets, FlatMapBucket());
    }

    void insert_flat_direct(uint64_t key, uint32_t offset, uint32_t size) {
        size_t idx = hash_func(key) % num_buckets;
        size_t steps = 0;
        while (table[idx].key != 0xFFFFFFFFFFFFFFFFULL && table[idx].key != key && steps < num_buckets) {
            idx = (idx + 1) % num_buckets;
            steps++;
        }
        table[idx].key = key;
        table[idx].offset = offset;
        table[idx].size = size;
    }

    inline std::pair<const FlatMatchInfo*, uint32_t> find_slice(uint64_t key) const {
        size_t idx = hash_func(key) % num_buckets;
        size_t steps = 0;
        while (table[idx].key != 0xFFFFFFFFFFFFFFFFULL && steps < num_buckets) {
            if (table[idx].key == key) {
                if (table[idx].size == 0) return {nullptr, 0};
                return {&global_match_pool[table[idx].offset], table[idx].size};
            }
            idx = (idx + 1) % num_buckets;
            steps++;
        }
        return {nullptr, 0}; 
    }
    const std::vector<FlatMapBucket>& get_table() const { return table; }
    size_t bucket_count() const { return num_buckets; }
};

SuperFastFlatMap pos_index;
std::unordered_map<std::string, double> gene_counts;
std::vector<std::vector<double>> gene_depth;
uint32_t num_genes = 0;

std::vector<uint8_t> stream_chunk_buf;
size_t global_export_cursor = 0;
size_t global_export_total_size = 0;
size_t current_bucket_idx = 0;
static uint32_t current_gene_idx = 0; 
int export_phase = 0; 

extern "C" {

// 修正前：bool wasm_load_index_stream(uint8_t* buffer_ptr, uint64_t buffer_len, bool is_protein_mode)
// 🎯【ピンポイント修正】buffer_len を size_t (32bit) に変更してJS側からの呼び出しバグを防止
EMSCRIPTEN_KEEPALIVE
bool wasm_load_index_stream(uint8_t* buffer_ptr, size_t buffer_len, bool is_protein_mode) {
    if (!buffer_ptr || buffer_len == 0) return false;
    
    gene_names.clear();
    gene_seqs_2bit.clear();
    gene_counts.clear();
    global_match_pool.clear();
    global_match_pool.shrink_to_fit(); 
    pos_index.resize(1);               
    num_genes = 0;
    
    uint64_t offset = 0;
    auto read_bytes = [&](void* dest, size_t bytes) {
        if (offset + bytes > buffer_len) return false;
        std::memcpy(dest, buffer_ptr + offset, bytes);
        offset += bytes;
        return true;
    };

    uint64_t total_genes = 0;
    if (!read_bytes(&total_genes, sizeof(total_genes))) return false;
    num_genes = static_cast<uint32_t>(total_genes);

    gene_names.reserve(num_genes);
    gene_seqs_2bit.reserve(num_genes);

    // 💡【自動検知修正用】2bit圧縮前の「本当の塩基長」を記録する配列
    std::vector<size_t> original_gene_lengths(num_genes, 0);

    for (uint32_t i = 0; i < num_genes; ++i) {
        uint64_t name_len = 0; 
        if (!read_bytes(&name_len, sizeof(name_len))) return false;
        std::vector<char> name_buf(name_len); 
        if (!read_bytes(name_buf.data(), name_len)) return false;
        gene_names.push_back(std::string(name_buf.begin(), name_buf.end()));

        uint64_t glen = 0; 
        if (!read_bytes(&glen, sizeof(glen))) return false;
        std::vector<uint8_t> sliced_seq(glen);
        if (glen > 0) { if (!read_bytes(sliced_seq.data(), glen)) return false; }
        
        // 🎯【ピンポイント修正①】プロテインモードは1要素1アミノ酸、DNAモードは1要素4塩基（2bit）なので元の長さを正しく復元
        original_gene_lengths[i] = is_protein_mode ? glen : (glen * 4);
        
        gene_seqs_2bit.push_back(std::move(sliced_seq));
    }

    uint64_t valid_bucket_count = 0; 
    if (!read_bytes(&valid_bucket_count, sizeof(valid_bucket_count))) return false;
    
    pos_index.resize(valid_bucket_count);

    uint64_t remaining_bytes = buffer_len - offset;
    uint64_t bucket_overhead = valid_bucket_count * 16; 
    uint64_t pure_data_bytes = (remaining_bytes > bucket_overhead) ? (remaining_bytes - bucket_overhead) : 0;
    uint64_t actual_stored_kmers = pure_data_bytes / 8; 

    size_t detected_k = is_protein_mode ? 6 : 20;
    size_t detected_w = 1;
    bool match_found = false;

    size_t min_k = is_protein_mode ? 3 : 15;
    size_t max_k = is_protein_mode ? 12 : 32;

    for (size_t try_w = 1; try_w <= 5; ++try_w) {
        for (size_t try_k = min_k; try_k <= max_k; ++try_k) {
            uint64_t simulated_kmers = 0;
            for (uint32_t gid = 0; gid < num_genes; ++gid) {
                // 🎯【ピンポイント修正②】圧縮バイト数ではなく、復元した「本当の塩基長」でk-mer数をシミュレーション
                if (original_gene_lengths[gid] >= try_k) {
                    simulated_kmers += (original_gene_lengths[gid] - try_k + try_w) / try_w;
                }
            }
            if (simulated_kmers >= actual_stored_kmers && (simulated_kmers - actual_stored_kmers) < 1000) {
                detected_k = try_k;
                detected_w = try_w;
                match_found = true;
                break;
            }
        }
        if (match_found) break;
    }

    kmer_mask = is_protein_mode ? ((detected_k >= 16) ? ~0ULL : (1ULL << (detected_k * 4)) - 1) 
                                : ((detected_k >= 32) ? ~0ULL : (1ULL << (detected_k * 2)) - 1);

    std::cout << "🤖 [Wasm-L AUTO-DETECT] Analyzed index: k-mer=" << detected_k 
              << " | step=" << detected_w << " (" << (match_found ? "PERFECT" : "ESTIMATED") << ")" << std::endl;

    global_match_pool.resize(actual_stored_kmers);
    uint32_t current_pool_idx = 0;

    for (uint64_t i = 0; i < valid_bucket_count; ++i) {
        uint64_t bkey = 0; uint64_t val_size = 0;
        if (!read_bytes(&bkey, sizeof(bkey))) return false;
        if (!read_bytes(&val_size, sizeof(val_size))) return false;

        uint32_t start_offset = current_pool_idx;
        for (uint64_t j = 0; j < val_size; ++j) {
            if (!read_bytes(&global_match_pool[current_pool_idx].gene_id, 4)) return false;
            if (!read_bytes(&global_match_pool[current_pool_idx].pos, 4)) return false;
            current_pool_idx++;
        }
        // 🎯 ネイティブ側から「key昇順」で挿入されるため、衝突アルゴリズムの挙動が100%完全一致します
        pos_index.insert_flat_direct(bkey, start_offset, static_cast<uint32_t>(val_size));
    }

    gene_depth.resize(num_genes);
    for (uint32_t gid = 0; gid < num_genes; ++gid) {
        gene_depth[gid].assign(gene_seqs_2bit[gid].size(), 0.0);
    }

    std::cout << "[ChomVC Wasm Engine] Index mounted successfully as a flat array." << std::endl;
    return true;
}

EMSCRIPTEN_KEEPALIVE
bool wasm_load_fasta_stream(uint8_t* buffer_ptr, int buffer_len, int kmer_len, bool is_protein_mode) {
    if (!buffer_ptr || buffer_len == 0 || kmer_len <= 0) return false;

    gene_names.clear();
    gene_seqs_2bit.clear();
    global_match_pool.clear();
    gene_counts.clear(); 
    num_genes = 0;

    global_match_pool.clear();
    global_match_pool.shrink_to_fit(); 
    pos_index.resize(1);               
    
    std::string_view fasta_stream(reinterpret_cast<const char*>(buffer_ptr), buffer_len);
    size_t cursor = 0;
    
    std::string current_name = "";
    std::vector<uint8_t> current_seq;

    while (cursor < fasta_stream.size()) {
        size_t next_line = fasta_stream.find('\n', cursor);
        if (next_line == std::string_view::npos) next_line = fasta_stream.size();
        
        std::string_view line = fasta_stream.substr(cursor, next_line - cursor);
        cursor = next_line + 1;

        if (line.empty()) continue;
        if (line.back() == '\r') line.remove_suffix(1); 

        if (line[0] == '>') {
            if (!current_name.empty() && !current_seq.empty()) {
                gene_names.push_back(current_name);
                gene_seqs_2bit.push_back(std::move(current_seq));
                current_seq.clear();
            }
            size_t space_idx = line.find_first_of(" \t\r");
            current_name = (space_idx != std::string_view::npos) ? std::string(line.substr(1, space_idx - 1)) : std::string(line.substr(1));
        } else {
            size_t start_idx = current_seq.size();
            current_seq.resize(start_idx + line.length());
            for (size_t idx = 0; idx < line.length(); ++idx) {
                // 💡 is_protein_mode が false のときは、確実に std::toupper された文字を char_to_2bit に渡す
                current_seq[start_idx + idx] = is_protein_mode ? char_to_murphy10(line[idx]) : char_to_2bit(static_cast<char>(std::toupper(static_cast<unsigned char>(line[idx]))));
            }
        }
    }
    if (!current_name.empty() && !current_seq.empty()) {
        gene_names.push_back(current_name);
        gene_seqs_2bit.push_back(std::move(current_seq));
    }

    num_genes = static_cast<uint32_t>(gene_names.size());
    if (num_genes == 0) return false;

    uint64_t mask = is_protein_mode ? ((kmer_len >= 16) ? ~0ULL : (1ULL << (kmer_len * 4)) - 1)
                                    : ((kmer_len >= 32) ? ~0ULL : (1ULL << (kmer_len * 2)) - 1);
    
    kmer_mask = mask;

    uint64_t total_kmers = 0;
    for (uint32_t gid = 0; gid < num_genes; ++gid) {
        if (gene_seqs_2bit[gid].size() >= static_cast<size_t>(kmer_len)) {
            total_kmers += (gene_seqs_2bit[gid].size() - kmer_len + 1);
        }
    }

    struct TmpKmerNode {
        uint64_t key;
        uint32_t gene_id;
        uint32_t pos;
    };
    std::vector<TmpKmerNode> kmer_pool;
    kmer_pool.reserve(total_kmers);

    for (uint32_t gid = 0; gid < num_genes; ++gid) {
        const auto& seq = gene_seqs_2bit[gid];
        if (seq.size() < static_cast<size_t>(kmer_len)) continue;

        size_t max_windows = seq.size() - kmer_len;
        for (size_t i = 0; i <= max_windows; ++i) {
            uint64_t packed = pack_initial_kmer(seq, i, kmer_len, is_protein_mode) & mask;
            kmer_pool.push_back({packed, gid, static_cast<uint32_t>(i)});
        }
    }

    // 🎯【ピンポイント修正①】CLI版のオンザフライ構築と配列の並び順を100%完全同期させるための3重複合ソート
    std::sort(kmer_pool.begin(), kmer_pool.end(), [](const TmpKmerNode& a, const TmpKmerNode& b) {
        if (a.key != b.key) return a.key < b.key;
        if (a.gene_id != b.gene_id) return a.gene_id < b.gene_id;
        return a.pos < b.pos;
    });

    size_t unique_kmers = 0;
    if (!kmer_pool.empty()) {
        unique_kmers = 1;
        for (size_t i = 1; i < kmer_pool.size(); ++i) {
            if (kmer_pool[i].key != kmer_pool[i-1].key) unique_kmers++;
        }
    }

    pos_index.resize(unique_kmers);
    global_match_pool.resize(total_kmers);

    // 🎯【ピンポイント修正②】マルチヒットアサインの力関係をCLI版と同期させる集約処理
    size_t pool_idx = 0;
    while (pool_idx < kmer_pool.size()) {
        uint64_t current_key = kmer_pool[pool_idx].key;
        uint32_t start_offset = static_cast<uint32_t>(pool_idx);
        uint32_t match_count = 0;

        // 同一キーのノードをすべて正確に global_match_pool に転写（複合ソートにより並び順がCLI版と完全一致します）
        while (pool_idx < kmer_pool.size() && kmer_pool[pool_idx].key == current_key) {
            global_match_pool[start_offset + match_count].gene_id = kmer_pool[pool_idx].gene_id;
            global_match_pool[start_offset + match_count].pos = kmer_pool[pool_idx].pos;
            match_count++;
            pool_idx++;
        }
        
        // 1つのk-merキーに対して、すべての遺伝子ヒット情報を1本の正確なリンク配列としてマウント
        pos_index.insert_flat_direct(current_key, start_offset, match_count);
    }
    
    gene_depth.resize(num_genes);
    for (uint32_t gid = 0; gid < num_genes; ++gid) {
        gene_depth[gid].assign(gene_seqs_2bit[gid].size(), 0.0);
    }

    std::cout << "[ChomVC Wasm Engine] On-the-fly parsing complete. Total genes: " << num_genes << std::endl;
    return true;
}
  
EMSCRIPTEN_KEEPALIVE
void wasm_reset_quant_counters() {
    gene_counts.clear();
    global_variant_counts.clear();
    for (uint32_t gid = 0; gid < num_genes; ++gid) {
        if (gid < gene_depth.size()) std::fill(gene_depth[gid].begin(), gene_depth[gid].end(), 0.0);
    }
}

EMSCRIPTEN_KEEPALIVE
void run_chomvc_wasm_chunk(uint8_t* buffer_ptr, int buffer_len, bool is_protein_mode, bool enable_variant_calling, int kmer_len, int window_step) {
    if (buffer_len <= 0 || !buffer_ptr || num_genes == 0) return;

    kmer_mask = is_protein_mode ? ((kmer_len >= 16) ? ~0ULL : (1ULL << (kmer_len * 4)) - 1) 
                                : ((kmer_len >= 32) ? ~0ULL : (1ULL << (kmer_len * 2)) - 1);

    JSVcfStream out_vcf;
    JSProteinStream out_query_rank;

    std::vector<PairReadData> chunk;
    std::string_view fastq_stream(reinterpret_cast<const char*>(buffer_ptr), buffer_len);
    size_t cursor = 0;

    while (cursor < fastq_stream.size()) {
        size_t next_line = fastq_stream.find('\n', cursor);
        if (next_line == std::string_view::npos) break;
        std::string_view l1 = fastq_stream.substr(cursor, next_line - cursor);
        cursor = next_line + 1;
        if (l1.empty()) continue;

        if (l1[0] == '@' || l1[0] == '>') {
            size_t seq_end = fastq_stream.find('\n', cursor);
            if (seq_end == std::string_view::npos) break;
            std::string_view body_seq1 = fastq_stream.substr(cursor, seq_end - cursor);
            cursor = seq_end + 1;

            if (l1[0] == '@') {
                size_t plus_line = fastq_stream.find('\n', cursor);
                if (plus_line != std::string_view::npos) cursor = plus_line + 1;
                size_t qual_line = fastq_stream.find('\n', cursor);
                if (qual_line != std::string_view::npos) cursor = qual_line + 1;
            }

            PairReadData prd;
            size_t space1 = l1.find_first_of(" \t\r");
            prd.id = (space1 != std::string_view::npos) ? std::string(l1.substr(1, space1 - 1)) : std::string(l1.substr(1));
            
            prd.r1_seq_2bit.resize(body_seq1.length());
            for (size_t idx = 0; idx < body_seq1.length(); ++idx) {
                prd.r1_seq_2bit[idx] = is_protein_mode ? char_to_murphy10(body_seq1[idx]) : char_to_2bit(std::toupper(body_seq1[idx]));
            }
            chunk.push_back(std::move(prd));
        }
    }

    if (chunk.empty()) return;

    std::vector<DetectedVariant> thread_variant_pools;
    std::vector<double> local_gene_counts(num_genes, 0.0);
    std::vector<uint32_t> local_thread_hits(num_genes, 0); 

    for (size_t c_idx = 0; c_idx < chunk.size(); ++c_idx) {
        auto& prd = chunk[c_idx]; 
        size_t read_len = prd.r1_seq_2bit.size();
        if (read_len < static_cast<size_t>(kmer_len)) continue;

        std::vector<std::vector<uint8_t>> strands = {prd.r1_seq_2bit};
        if (!is_protein_mode) strands.push_back(reverse_complement_2bit(prd.r1_seq_2bit));

        uint32_t top_h1 = 0, top_h2 = 0; int32_t top_off1 = -1, top_off2 = -1; uint32_t top_gid = 0; bool is_rc_best = false;

        for (size_t st = 0; st < strands.size(); ++st) {
            std::unordered_map<uint32_t, std::vector<int32_t>> hits_by_gene;
            size_t num_windows = read_len - kmer_len;
            for (size_t i = 0; i <= num_windows; i += window_step) {
                uint64_t packed = pack_initial_kmer(strands[st], i, kmer_len, is_protein_mode) & kmer_mask;
                auto slice = pos_index.find_slice(packed);
                if (slice.first) {
                    for (uint32_t s = 0; s < slice.second; ++s) {
                        const auto& match = slice.first[s];
                        int32_t offset = static_cast<int32_t>(match.pos) - i;
                        hits_by_gene[match.gene_id].push_back(offset);
                    }
                }
            }
            for (const auto& pair : hits_by_gene) {
                uint32_t gid = pair.first; const auto& offs = pair.second;
                if (st == 0) { local_thread_hits[gid] += offs.size(); } 
                std::unordered_map<int32_t, uint32_t> off_counts;
                for (int32_t o : offs) off_counts[o]++;
                uint32_t h1 = 0, h2 = 0; int32_t o1 = -1, o2 = -1;
                for (const auto& c : off_counts) {
                    if (c.second > h1) { h2 = h1; o2 = o1; h1 = c.second; o1 = c.first; }
                    else if (c.second > h2) { h2 = c.second; o2 = c.first; }
                }
                if (h1 > top_h1) { top_h1 = h1; top_h2 = h2; top_off1 = o1; top_off2 = o2; top_gid = gid; is_rc_best = (st == 1); }
            }
        }

        if (top_h1 < 3) continue; 

        if (enable_variant_calling) {
            if (top_off2 == -1 || top_h2 < 2) {
                local_gene_counts[top_gid] += 1.0;
                continue; 
            }
        }
        
        uint32_t gene_id = top_gid;
        const auto& ref_seq = gene_seqs_2bit[gene_id];
        // ── 指定位置（run_chomvc_wasm_chunk 関数内の参照配列取得）から開始 ──
        if (top_off1 < 0 || (top_off1 + static_cast<int32_t>(read_len)) > static_cast<int32_t>(ref_seq.size())) continue;
        
        local_gene_counts[gene_id] += 1.0;

        if (is_protein_mode) {
            // 💡 std::map によるソートを排除し、最大値（Top 1）だけを記録する最速フラグ
            bool hit_found = false;
            uint32_t best_ref_id = 0;
            double best_q_cov = -1.0;
            double best_r_cov = 0.0;
            double best_hits = 0.0;
            size_t best_q_span = 0;
            size_t best_r_start = 0;
            size_t best_r_end = 0;

            for (uint32_t g = 0; g < num_genes; ++g) {
                double hits = local_thread_hits[g];
                if (hits >= 1) {
                    size_t q_len = read_len; 
                    size_t r_len = gene_seqs_2bit[g].size();
                    
                    double max_q_kmers = (q_len >= static_cast<size_t>(kmer_len)) ? (q_len - kmer_len + 1) : 1.0;
                    double q_cov_pct = (hits / max_q_kmers) * 100.0; 
                    if (q_cov_pct > 100.0) q_cov_pct = 100.0;
                    
                    // 💡 Top 1（最もクエリカバー率が高いもの）を線形探索でキープ
                    if (q_cov_pct > best_q_cov) {
                        best_q_cov = q_cov_pct;
                        best_ref_id = g;
                        best_hits = hits;
                        
                        double max_r_kmers = (r_len >= static_cast<size_t>(kmer_len)) ? (r_len - kmer_len + 1) : 1.0;
                        best_r_cov = (hits / max_r_kmers) * 100.0; 
                        if (best_r_cov > 100.0) best_r_cov = 100.0;

                        best_q_span = static_cast<size_t>(hits + kmer_len - 1); 
                        if (best_q_span > q_len) best_q_span = q_len;
                        
                        best_r_start = (g == gene_id) ? static_cast<size_t>(top_off1) : 0;
                        best_r_end = best_r_start + best_q_span; 
                        if (best_r_end > r_len) best_r_end = r_len;
                        
                        hit_found = true;
                    }
                }
                local_thread_hits[g] = 0; // カウンタのリセット
            }

            // 💡 文字列の組み立てを1個分だけに激減させ、データ量を削減
            std::stringstream ss;
            ss << prd.id << "\t" << read_len;
            if (hit_found) {
                ss << "\t" << gene_names[best_ref_id] << "(" 
                   << std::fixed << std::setprecision(1) << best_q_cov << "%/" 
                   << best_r_cov << "%/" << static_cast<int>(best_hits) << ")[" 
                   << read_len << ":" << gene_seqs_2bit[best_ref_id].size() << "]{Q:[" 
                   << 1 << "-" << best_q_span << "]:R:[" << (best_r_start + 1) << "-" << best_r_end << "]}";
            } else {
                ss << "\t-";
            }
            prd.r1_raw_seq = ss.str(); 
        }

        if (!enable_variant_calling) continue;

        for (size_t idx = 0; idx < read_len; ++idx) { 
            gene_depth[gene_id][top_off1 + idx] += 1.0; 
        }
        int32_t block_snp_start = 999999, block_snp_end = -1;

        if (top_off2 != -1 && top_h1 >= 2 && top_h2 >= 2) {
            int32_t jump_delta = top_off1 - top_off2; int32_t indel_len = std::abs(jump_delta);
            if (indel_len <= 100) {
                bool is_deletion = !((top_h1 >= top_h2 && jump_delta > 0) || (top_h1 < top_h2 && jump_delta < 0));
                size_t breakpoint_read_idx = (top_h1 >= top_h2) ? (top_h1 * window_step) : (top_h2 * window_step);
                if (breakpoint_read_idx < static_cast<size_t>(kmer_len) || breakpoint_read_idx >= read_len) breakpoint_read_idx = read_len / 2;
                int32_t base_offset = (top_h1 >= top_h2) ? top_off1 : top_off2;
                uint32_t global_anchor_pos = static_cast<uint32_t>(base_offset + breakpoint_read_idx + kmer_len - 1);
                uint32_t vcf_pos = global_anchor_pos - 1;
                size_t shifted_read_idx = breakpoint_read_idx + kmer_len - 1;

                if (vcf_pos > 0 && vcf_pos + indel_len < ref_seq.size()) {
                    std::string ref_allele(1, bit_to_char(ref_seq[vcf_pos])), alt_allele = ref_allele;
                    if (is_deletion) {
                          for (int32_t d = 0; d < indel_len; ++d) ref_allele += bit_to_char(ref_seq[global_anchor_pos + d]);
                          thread_variant_pools.push_back({gene_id, vcf_pos, ref_allele, alt_allele, 1.0});
                          block_snp_start = shifted_read_idx > 5 ? shifted_read_idx - 5 : 0; block_snp_end = shifted_read_idx + 5;
                    } else {
                        if (shifted_read_idx + indel_len <= read_len) {
                            for (int32_t d = 0; d < indel_len; ++d) alt_allele += bit_to_char(strands[is_rc_best ? 1 : 0][shifted_read_idx + d]);
                            thread_variant_pools.push_back({gene_id, vcf_pos, ref_allele, alt_allele, 1.0});
                            block_snp_start = shifted_read_idx; block_snp_end = shifted_read_idx + indel_len + 5;
                        }
                    }
                }
            }
        }

        for (size_t idx = 0; idx < read_len; ++idx) {
            if (static_cast<int32_t>(idx) >= block_snp_start && static_cast<int32_t>(idx) <= block_snp_end) continue;
            uint8_t r_base_bit = ref_seq[top_off1 + idx], q_base_bit = strands[is_rc_best ? 1 : 0][idx];
            if (r_base_bit != q_base_bit) thread_variant_pools.push_back({gene_id, static_cast<uint32_t>(top_off1 + idx), std::string(1, bit_to_char(r_base_bit)), std::string(1, bit_to_char(q_base_bit)), 1.0});
        }
    }
    
    for (const auto& var : thread_variant_pools) {
        std::string key = std::to_string(var.gene_id) + ":" + std::to_string(var.pos) + ":" + var.ref_str + ":" + var.alt_str;
        global_variant_counts[key] += var.weight;
    }

    for (uint32_t gid = 0; gid < num_genes; ++gid) { 
        if (local_gene_counts[gid] > 0.0) gene_counts[gene_names[gid]] += local_gene_counts[gid]; 
    }

    if (is_protein_mode) {
        for (auto& prd : chunk) { 
            if (!prd.r1_raw_seq.empty()) {
                out_query_rank << prd.r1_raw_seq << "\n";
            }
        }
    }

    // 💡 チャンク終了のタイミングで、溜まっている全バッファをJSへ一斉フラッシュ
    out_vcf.flush();
    out_query_rank.flush();
} // run_chomvc_wasm_chunk の終了括弧


EMSCRIPTEN_KEEPALIVE
const char* wasm_get_final_counts_tsv() {
    static std::string tsv_output_matrix;
    std::stringstream ss;
    
    std::vector<double> normalized_len_counts(num_genes, 0.0);
    double total_normalized_sum = 0.0;

    for (uint32_t gid = 0; gid < num_genes; ++gid) {
        double count = gene_counts[gene_names[gid]];
        double gene_len = static_cast<double>(gene_seqs_2bit[gid].size());
        if (gene_len > 0.0) {
            normalized_len_counts[gid] = count / gene_len;
            total_normalized_sum += normalized_len_counts[gid];
        }
    }

    ss << "Gene_ID\tLength\tCount\tTPM\n";
    
    std::vector<std::pair<std::string, uint32_t>> sorted_output_genes;
    for (uint32_t gid = 0; gid < num_genes; ++gid) {
        sorted_output_genes.push_back({gene_names[gid], gid});
    }
    std::sort(sorted_output_genes.begin(), sorted_output_genes.end());

    for (const auto& pair : sorted_output_genes) {
        std::string gname = pair.first;
        uint32_t gid = pair.second;
        double count = gene_counts[gname];
        size_t len = gene_seqs_2bit[gid].size();
        
        double tpm = 0.0;
        if (total_normalized_sum > 0.0) {
            tpm = (normalized_len_counts[gid] / total_normalized_sum) * 1000000.0;
        }

        ss << gname << "\t" << len << "\t" 
           << std::fixed << std::setprecision(2) << count << "\t" 
           << std::fixed << std::setprecision(4) << tpm << "\n";
    }
    
    tsv_output_matrix = ss.str();
    return tsv_output_matrix.c_str();
}

// 💡 状態管理用にWasm側のグローバルスコープ（上部）にある変数の直下に以下の1行を追加、または関数内で扱えるようにします
static std::vector<const FlatMapBucket*> wasm_sorted_export_buckets;

EMSCRIPTEN_KEEPALIVE
void wasm_prepare_index_export() {
    global_export_total_size = 8; 
    for (uint32_t i = 0; i < num_genes; ++i) {
        global_export_total_size += 8 + gene_names[i].size() + 8 + gene_seqs_2bit[i].size();
    }
    global_export_total_size += 8; 
    
    // 🎯【ピンポイント修正①】エクスポート用バケットをキー順にソートしてキャッシュ
    const auto& bucket_table = pos_index.get_table();
    wasm_sorted_export_buckets.clear();
    for (const auto& bucket : bucket_table) {
        if (bucket.key != 0xFFFFFFFFFFFFFFFFULL) {
            wasm_sorted_export_buckets.push_back(&bucket);
            global_export_total_size += 8 + 8 + (bucket.size * sizeof(FlatMatchInfo)); 
        }
    }
    std::sort(wasm_sorted_export_buckets.begin(), wasm_sorted_export_buckets.end(), [](const FlatMapBucket* a, const FlatMapBucket* b) {
        return a->key < b->key;
    });
    
    global_export_cursor = 0;
    current_gene_idx = 0;
    current_bucket_idx = 0;
    export_phase = 1; 
    stream_chunk_buf.clear();
}

EMSCRIPTEN_KEEPALIVE
const uint8_t* wasm_pump_index_chunk(uint32_t* out_chunk_size, uint64_t* out_total_file_size) {
    if (export_phase == 3 || !out_chunk_size || !out_total_file_size) {
        if (out_chunk_size) *out_chunk_size = 0;
        return nullptr;
    }
    *out_total_file_size = global_export_total_size;

    stream_chunk_buf.clear();
    const size_t CHUNK_TARGET_LIMIT = 4 * 1024 * 1024;

    auto append_to_chunk = [](const void* src, size_t bytes) {
        const uint8_t* p = reinterpret_cast<const uint8_t*>(src);
        stream_chunk_buf.insert(stream_chunk_buf.end(), p, p + bytes);
        global_export_cursor += bytes;
    };

    if (export_phase == 1) {
        if (global_export_cursor == 0) {
            uint64_t total_genes = static_cast<uint64_t>(num_genes);
            append_to_chunk(&total_genes, sizeof(total_genes));
        }

        while (current_gene_idx < num_genes && stream_chunk_buf.size() < CHUNK_TARGET_LIMIT) {
            uint64_t name_len = static_cast<uint64_t>(gene_names[current_gene_idx].size());
            append_to_chunk(&name_len, sizeof(name_len));
            append_to_chunk(gene_names[current_gene_idx].data(), name_len);

            uint64_t glen = static_cast<uint64_t>(gene_seqs_2bit[current_gene_idx].size());
            append_to_chunk(&glen, sizeof(glen));
            if (glen > 0) {
                append_to_chunk(gene_seqs_2bit[current_gene_idx].data(), glen);
            }
            current_gene_idx++;
        }

        if (current_gene_idx >= num_genes) {
            export_phase = 2; 
        }
    }

    if (export_phase == 2) {
        if (current_bucket_idx == 0 && stream_chunk_buf.size() < CHUNK_TARGET_LIMIT) {
            uint64_t valid_bucket_count = static_cast<uint64_t>(wasm_sorted_export_buckets.size());
            append_to_chunk(&valid_bucket_count, sizeof(valid_bucket_count));
        }

        // 🎯【ピンポイント修正②】find_sliceによる重いハッシュ再探索(O(N2))を完全撤廃。
        // キャッシュされたソート済バケットから直接 offsets を引き、インデックスプールから安全かつ爆速でメモリコピーを行います。
        while (current_bucket_idx < wasm_sorted_export_buckets.size() && stream_chunk_buf.size() < CHUNK_TARGET_LIMIT) {
            const auto* bucket_ptr = wasm_sorted_export_buckets[current_bucket_idx];
            
            uint64_t bkey = bucket_ptr->key;
            append_to_chunk(&bkey, sizeof(bkey));

            uint64_t val_size = static_cast<uint64_t>(bucket_ptr->size);
            append_to_chunk(&val_size, sizeof(val_size));

            if (val_size > 0) {
                uint32_t pool_offset = bucket_ptr->offset;
                append_to_chunk(&global_match_pool[pool_offset], val_size * sizeof(FlatMatchInfo));
            }
            current_bucket_idx++;
        }

        if (current_bucket_idx >= wasm_sorted_export_buckets.size()) {
            export_phase = 3; 
            wasm_sorted_export_buckets.clear();
            wasm_sorted_export_buckets.shrink_to_fit();
        }
    }

    *out_chunk_size = static_cast<uint32_t>(stream_chunk_buf.size());
    return stream_chunk_buf.data();
}

EMSCRIPTEN_KEEPALIVE
const char* wasm_get_final_vcf() {
    static std::string vcf_output_string;
    std::stringstream ss;

    struct CandidateVar {
        std::string gene;
        uint32_t pos; // 1-based VCF POS
        std::string ref;
        std::string alt;
        double dp;
        double af;
    };
    std::vector<CandidateVar> candidates;

    for (const auto& pair : global_variant_counts) {
        std::stringstream keyss(pair.first);
        std::string sgid, spos, ref_str, alt_str;
        std::getline(keyss, sgid, ':');
        std::getline(keyss, spos, ':');
        std::getline(keyss, ref_str, ':');
        std::getline(keyss, alt_str, ':');

        uint32_t gid = std::stoul(sgid);
        uint32_t pos = std::stoul(spos);

        if (gid >= gene_depth.size() || pos >= gene_depth[gid].size()) continue;
        double dp = gene_depth[gid][pos];
        if (dp < 5.0) continue;

        double alt_count = pair.second;
        double af = alt_count / dp;

        if (af >= 0.05) {
            candidates.push_back({gene_names[gid], pos + 1, ref_str, alt_str, dp, af});
        }
    }

    // 遺伝子名・数値座標順に正しくソート
    std::sort(candidates.begin(), candidates.end(), [](const CandidateVar& a, const CandidateVar& b) {
        if (a.gene != b.gene) return a.gene < b.gene;
        if (a.pos != b.pos) return a.pos < b.pos;
        return a.alt < b.alt;
    });

    // フレームシフト暴走由来の高密度連続SNP（15bp以内に3個以上）を除外して出力
    const uint32_t DENSE_WINDOW_BP = 15;
    const int MAX_SNPS_IN_WINDOW = 2;
    size_t n_cand = candidates.size();

    for (size_t i = 0; i < n_cand; ++i) {
        const auto& v = candidates[i];
        bool is_snp = (v.ref.size() == 1 && v.alt.size() == 1);

        if (is_snp) {
            int nearby_snps = 1;
            for (size_t j = i; j > 0; --j) {
                const auto& prev = candidates[j - 1];
                if (prev.gene != v.gene || (v.pos - prev.pos) > DENSE_WINDOW_BP) break;
                if (prev.ref.size() == 1 && prev.alt.size() == 1) {
                    nearby_snps++;
                }
            }
            for (size_t j = i + 1; j < n_cand; ++j) {
                const auto& next = candidates[j];
                if (next.gene != v.gene || (next.pos - v.pos) > DENSE_WINDOW_BP) break;
                if (next.ref.size() == 1 && next.alt.size() == 1) {
                    nearby_snps++;
                }
            }
            if (nearby_snps > MAX_SNPS_IN_WINDOW) {
                continue;
            }
        }

        ss << v.gene << "\t" << v.pos << "\t.\t" << v.ref << "\t" << v.alt << "\t.\tPASS\t"
           << "DP=" << std::fixed << std::setprecision(1) << v.dp
           << ";AF=" << std::fixed << std::setprecision(2) << v.af << "\n";
    }

    vcf_output_string = ss.str();
    return vcf_output_string.c_str();
}
    
} // End of extern "C" block
