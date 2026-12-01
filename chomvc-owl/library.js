// library.js
mergeInto(LibraryManager.library, {
  js_vcf_line_callback: function(ptr) {
    self.postMessage({ type: "vcf_line", data: UTF8ToString(ptr) });
  },
  js_protein_line_callback: function(ptr) {
    self.postMessage({ type: "protein_line", data: UTF8ToString(ptr) });
  }
});
