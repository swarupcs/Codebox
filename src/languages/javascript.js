import { NODE_RUN_LIMITS } from './nodeLimits.js';

export default {
  id: 63,
  name: 'JavaScript (Node.js 18.15.0)',
  is_archived: false,
  source_file: 'main.js',
  compile_cmd: null,
  run_cmd: 'node main.js',
  test_runner: 'node',
  image: 'codebox/node:18',
  ...NODE_RUN_LIMITS,
};
