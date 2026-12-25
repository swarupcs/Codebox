import { GCC_FLAGS } from './gccFlags.js';

export default {
  id: 50,
  name: 'C (GCC 9.4.0)',
  is_archived: false,
  source_file: 'main.c',
  compile_cmd: `gcc ${GCC_FLAGS} -std=c17 -o main main.c -lm`,
  run_cmd: './main',
  test_runner: 'native',
  image: 'codebox/gcc:9',
};
