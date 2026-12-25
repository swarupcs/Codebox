#!/usr/bin/env node
// Checks a running CodeBox: every language, the verdicts that depend on the
// processor (ARM or x86-64), and submissions with many test cases.
//
//   CODEBOX_URL=http://localhost:3000 AUTH_TOKEN=... node scripts/smoke-test.mjs

const url = process.env.CODEBOX_URL || 'http://localhost:3000';
const headers = { 'Content-Type': 'application/json', 'X-Auth-Token': process.env.AUTH_TOKEN || '' };

const C = 50;
const CPP = 54;
const JAVA = 62;
const JS = 63;
const PYTHON = 71;
const TS = 74;

const double = {
  [C]: '#include <stdio.h>\nint main(){int n;scanf("%d",&n);printf("%d",n*2);}',
  [CPP]: '#include <bits/stdc++.h>\nusing namespace std;\nint main(){int n;cin>>n;map<int,int> m;m[n]=2;cout<<n*m[n];}',
  [JAVA]: 'import java.util.*;public class Main{public static void main(String[] a){System.out.print(new Scanner(System.in).nextInt()*2);}}',
  [JS]: 'console.log(+require("fs").readFileSync(0,"utf8")*2)',
  [PYTHON]: 'print(int(input())*2)',
  [TS]: 'declare var require: any;\nconst n: number = +require("fs").readFileSync(0,"utf8");\nconsole.log(n*2)',
};
const names = { [C]: 'C', [CPP]: 'C++', [JAVA]: 'Java', [JS]: 'JavaScript', [PYTHON]: 'Python', [TS]: 'TypeScript' };
const cpp = (body) => `#include <bits/stdc++.h>\nusing namespace std;\nint main(){int n;cin>>n;${body}}`;

async function submit(body) {
  const started = performance.now();
  const response = await fetch(`${url}/submissions?wait=true`, { method: 'POST', headers, body: JSON.stringify(body) });
  let result = await response.json();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${JSON.stringify(result).slice(0, 200)}`);
  // A slow machine can outlast the API's wait
  while (result.token && (!result.status || result.status.id <= 2)) {
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    result = await (await fetch(`${url}/submissions/${result.token}`, { headers })).json();
  }
  return { ...result, ms: Math.round(performance.now() - started) };
}

let failed = 0;
async function check(name, body, status, stdout) {
  let line;
  try {
    const result = await submit(body);
    const ok = result.status?.id === status
      && (stdout === undefined || (result.stdout || '').trim() === stdout)
      && (!body.test_cases || status !== 3 || result.tests_passed === body.test_cases.length);
    if (!ok) failed++;
    line = `${ok ? 'ok  ' : 'FAIL'} ${name.padEnd(34)} ${String(result.ms).padStart(6)} ms`;
    if (!ok) {
      line += `\n     got ${JSON.stringify(result.status)} ${JSON.stringify(result.stdout)}`
        + ` ${(result.compile_output || result.stderr || result.message || '').slice(0, 400)}`;
    }
  } catch (error) {
    failed++;
    line = `FAIL ${name}: ${error.message}`;
  }
  console.log(line);
}

const cases = Array.from({ length: 200 }, (_, i) => ({ stdin: String(i), expected_output: String(i * 2) }));
for (const [id, source_code] of Object.entries(double)) {
  const base = { language_id: Number(id), source_code };
  await check(names[id], { ...base, stdin: '21' }, 3, '42');
  await check(`${names[id]}, 200 test cases`, { ...base, test_cases: cases }, 3);
}

for (const id of [C, CPP]) {
  const source_code = '#include <stdio.h>\nint main(){int n;scanf("%d",&n);printf("%d",7/n);}';
  await check(`${names[id]} division by zero`, { language_id: id, source_code, stdin: '0' }, 9);
}
await check('C++ modulo zero in a test case', {
  language_id: CPP, source_code: cpp('cout<<7%n;'), test_cases: [{ stdin: '0' }], stop_on_first_failure: false,
}, 9);
await check('C++ char is signed', { language_id: CPP, source_code: cpp('char c=n;cout<<(c<0);'), stdin: '200' }, 3, '1');
await check('C++ a*b+c rounds twice', {
  language_id: CPP, source_code: cpp('double a=0.1*n;printf("%g",a*10-1.0*n);'), stdin: '1',
}, 3, '0');
await check('C++ crash', { language_id: CPP, source_code: cpp('volatile int*p=nullptr;*p=n;'), stdin: '1' }, 7);
await check('C++ JSON library', {
  language_id: CPP, source_code: '#include <iostream>\n#include <json.hpp>\nint main(){std::cout<<nlohmann::json::parse("[42]")[0];}',
}, 3, '42');
await check('Java Gson', {
  language_id: JAVA, source_code: 'public class Main{public static void main(String[] a){System.out.print(new com.google.gson.Gson().toJson(new int[]{42}));}}',
}, 3, '[42]');
await check('Java division by zero', {
  language_id: JAVA, source_code: 'public class Main{public static void main(String[] a){int n=a.length;System.out.print(7/n);}}',
}, 11);
await check('Python endless loop', { language_id: PYTHON, source_code: 'while True: pass', cpu_time_limit: 1 }, 5);
await check('Python memory limit', { language_id: PYTHON, source_code: 'a=[1]*10**9' }, 12);
await check('C++ compile error', { language_id: CPP, source_code: 'int main(){return x;}' }, 6);

console.log(failed ? `\n${failed} FAILED` : '\nAll checks passed');
process.exitCode = failed ? 1 : 0;
