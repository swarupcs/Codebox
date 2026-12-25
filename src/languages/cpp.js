export default {
  id: 54,
  name: 'C++ (GCC 9.4.0)',
  is_archived: false,
  source_file: 'main.cpp',
  // The worker image has a precompiled bits/stdc++.h in pch/, built with these
  // same -O2 -std=c++17 flags (docker/worker/Dockerfile): change both together.
  // Images without that directory just use the normal header.
  compile_cmd: 'g++ -O2 -std=c++17 -I/usr/local/include/pch -I/usr/local/include -o main *.cpp',
  run_cmd: './main',
  test_runner: 'native',
  image: 'codebox/gcc:9',
  // nlohmann/json.hpp needs ~512MB to compile
  min_memory: 512000,
};
