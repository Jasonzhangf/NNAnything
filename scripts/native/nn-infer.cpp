#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

namespace {

constexpr char kMagic[8] = {'N', 'N', 'B', 'I', 'N', '0', '0', '1'};
constexpr uint32_t kFormatVersion = 1;
constexpr uint32_t kHeaderBytes = 28;
constexpr size_t kInputDim = 64;
constexpr size_t kHiddenDim = 64;
constexpr size_t kTotalFloats = 64 * 64 + 64 + 64 * 64 + 64 + 64 + 1; // 8385

struct Model {
  uint32_t input_dim = 0;
  uint32_t hidden_dim = 0;
  uint32_t output_dim = 0;
  std::string metadata_json;
  std::vector<double> w1;   // 64 * 64
  std::vector<double> b1;   // 64
  std::vector<double> w2;   // 64 * 64
  std::vector<double> b2;   // 64
  std::vector<double> wout; // 64
  double bout = 0.0;
};

uint32_t read_u32_le(const uint8_t* p) {
  return static_cast<uint32_t>(p[0])
       | (static_cast<uint32_t>(p[1]) << 8)
       | (static_cast<uint32_t>(p[2]) << 16)
       | (static_cast<uint32_t>(p[3]) << 24);
}

bool load_model(const std::string& path, Model& out, std::string& err) {
  std::ifstream in(path, std::ios::binary | std::ios::ate);
  if (!in) {
    err = "failed to open binary model: " + path;
    return false;
  }
  const std::streamsize size = in.tellg();
  if (size < static_cast<std::streamsize>(kHeaderBytes)) {
    err = "binary model smaller than header";
    return false;
  }
  in.seekg(0, std::ios::beg);
  std::vector<uint8_t> buf(static_cast<size_t>(size));
  if (!in.read(reinterpret_cast<char*>(buf.data()), size)) {
    err = "failed to read binary model";
    return false;
  }
  if (std::memcmp(buf.data(), kMagic, 8) != 0) {
    err = "invalid NNBIN magic";
    return false;
  }
  const uint32_t fmt = read_u32_le(buf.data() + 8);
  if (fmt != kFormatVersion) {
    err = "unsupported NNBIN format version";
    return false;
  }
  out.input_dim = read_u32_le(buf.data() + 12);
  out.hidden_dim = read_u32_le(buf.data() + 16);
  out.output_dim = read_u32_le(buf.data() + 20);
  if (out.input_dim != kInputDim || out.hidden_dim != kHiddenDim || out.output_dim != 1) {
    err = "unsupported model dimensions";
    return false;
  }
  const uint32_t meta_len = read_u32_le(buf.data() + 24);
  const size_t expected_total = static_cast<size_t>(kHeaderBytes) + meta_len + kTotalFloats * sizeof(double);
  if (buf.size() != expected_total) {
    err = "binary model byte size mismatch";
    return false;
  }
  out.metadata_json.assign(reinterpret_cast<const char*>(buf.data() + kHeaderBytes), meta_len);

  const uint8_t* wptr = buf.data() + kHeaderBytes + meta_len;
  auto read_doubles = [&](size_t count, std::vector<double>& dst) {
    dst.resize(count);
    std::memcpy(dst.data(), wptr, count * sizeof(double));
    wptr += count * sizeof(double);
  };
  read_doubles(kHiddenDim * kInputDim, out.w1);
  read_doubles(kHiddenDim, out.b1);
  read_doubles(kHiddenDim * kHiddenDim, out.w2);
  read_doubles(kHiddenDim, out.b2);
  read_doubles(kHiddenDim, out.wout);
  std::memcpy(&out.bout, wptr, sizeof(double));
  return true;
}

double forward_one(const Model& m, const double* x) {
  double h1[kHiddenDim];
  double h2[kHiddenDim];

  for (size_t i = 0; i < kHiddenDim; ++i) {
    double sum = m.b1[i];
    const double* row = &m.w1[i * kInputDim];
    for (size_t j = 0; j < kInputDim; ++j) {
      sum += row[j] * x[j];
    }
    h1[i] = sum > 0.0 ? sum : 0.0;
  }

  for (size_t i = 0; i < kHiddenDim; ++i) {
    double sum = m.b2[i];
    const double* row = &m.w2[i * kHiddenDim];
    for (size_t j = 0; j < kHiddenDim; ++j) {
      sum += row[j] * h1[j];
    }
    h2[i] = sum > 0.0 ? sum : 0.0;
  }

  double out = m.bout;
  for (size_t i = 0; i < kHiddenDim; ++i) {
    out += m.wout[i] * h2[i];
  }
  return out;
}

bool parse_number_array(const std::string& line, size_t& pos, std::vector<double>& vec) {
  while (pos < line.size() && line[pos] != '[') ++pos;
  if (pos >= line.size()) return false;
  ++pos;
  vec.clear();
  while (pos < line.size()) {
    while (pos < line.size() && (line[pos] == ' ' || line[pos] == '\t' || line[pos] == ',' || line[pos] == '\r' || line[pos] == '\n')) ++pos;
    if (pos < line.size() && line[pos] == ']') {
      ++pos;
      return true;
    }
    char* end = nullptr;
    double val = std::strtod(line.c_str() + pos, &end);
    if (end == line.c_str() + pos) return false;
    vec.push_back(val);
    pos = static_cast<size_t>(end - line.c_str());
  }
  return false;
}

bool handle_line(const Model& m, const std::string& line) {
  const size_t inputs_pos = line.find("\"inputs\"");
  if (inputs_pos != std::string::npos) {
    size_t pos = line.find('[', inputs_pos);
    if (pos == std::string::npos) return false;
    ++pos;
    std::vector<double> scores;
    std::vector<double> vec;
    while (pos < line.size()) {
      while (pos < line.size() && (line[pos] == ' ' || line[pos] == '\t' || line[pos] == ',' || line[pos] == '\r' || line[pos] == '\n')) ++pos;
      if (pos < line.size() && line[pos] == ']') break;
      if (!parse_number_array(line, pos, vec) || vec.size() != kInputDim) return false;
      scores.push_back(forward_one(m, vec.data()));
    }
    std::printf("{\"scores\":[");
    for (size_t i = 0; i < scores.size(); ++i) {
      if (i > 0) std::printf(",");
      std::printf("%.17g", scores[i]);
    }
    std::printf("]}\n");
    std::fflush(stdout);
    return true;
  }

  const size_t input_pos = line.find("\"input\"");
  if (input_pos != std::string::npos) {
    size_t pos = input_pos;
    std::vector<double> vec;
    if (!parse_number_array(line, pos, vec) || vec.size() != kInputDim) return false;
    const double score = forward_one(m, vec.data());
    std::printf("{\"score\":%.17g}\n", score);
    std::fflush(stdout);
    return true;
  }
  return false;
}

} // namespace

int main(int argc, char** argv) {
  if (argc < 3) {
    std::fprintf(stderr, "Usage: nn-infer (--info|--model|--serve) <model.nnbin>\n");
    return 1;
  }
  const std::string mode = argv[1];
  const std::string model_path = argv[2];

  Model m;
  std::string err;
  if (!load_model(model_path, m, err)) {
    std::fprintf(stderr, "%s\n", err.c_str());
    return 2;
  }

  if (mode == "--info") {
    std::printf("{\"formatVersion\":%u,\"inputDim\":%u,\"hiddenDim\":%u,\"outputDim\":%u,\"metadata\":%s}\n",
                kFormatVersion, m.input_dim, m.hidden_dim, m.output_dim, m.metadata_json.c_str());
    return 0;
  }

  if (mode == "--model" || mode == "--serve") {
    std::string line;
    while (std::getline(std::cin, line)) {
      if (line.empty()) continue;
      if (!handle_line(m, line)) {
        std::printf("{\"error\":\"invalid_input_json\"}\n");
        std::fflush(stdout);
        if (mode == "--model") return 3;
      }
      if (mode == "--model") break;
    }
    return 0;
  }

  std::fprintf(stderr, "Unknown mode: %s\n", mode.c_str());
  return 1;
}
