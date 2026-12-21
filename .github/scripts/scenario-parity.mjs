// Compares which shared scenarios pass on Android and on macOS.
//
//   node scenario-parity.mjs android-report <junit.xml>   Prints {"<id>": "passed" | "failed" | "skipped"} from
//                                                       the Android ScenarioTest JUnit report.
//   node scenario-parity.mjs compare                    Reads the two reports from ANDROID and MACOS and fails
//                                                       on any scenario missing, skipped or failing on either.
import { readFileSync } from 'node:fs';

const [mode, file] = process.argv.slice(2);

if (mode === 'android-report') {
  const xml = readFileSync(file, 'utf8');
  const report = {};
  // <testcase name="run[id]" …/> or <testcase name="run[id]" …>…<failure …>…</testcase>
  for (const m of xml.matchAll(/<testcase\b[^>]*\bname="run\[([^\]]+)\]"[^>]*?(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const body = m[3] ?? '';
    report[m[1]] = /<(failure|error)\b/.test(body) ? 'failed' : /<skipped\b/.test(body) ? 'skipped' : 'passed';
  }
  process.stdout.write(JSON.stringify(report));
} else if (mode === 'compare') {
  const android = JSON.parse(process.env.ANDROID || '{}');
  const macos = JSON.parse(process.env.MACOS || '{}');
  const ids = [...new Set([...Object.keys(android), ...Object.keys(macos)])].sort();
  const problems = [];
  if (ids.length === 0) problems.push('Neither platform reported any scenarios');
  for (const id of ids) {
    for (const [platform, report] of [['Android', android], ['macOS', macos]]) {
      const result = report[id];
      if (result !== 'passed') problems.push(`${id}: ${result ?? 'missing'} on ${platform}`);
    }
  }
  if (problems.length) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  console.log(`All ${ids.length} scenarios pass on both Android and macOS.`);
} else {
  console.error('Usage: scenario-parity.mjs android-report <junit.xml> | compare');
  process.exit(2);
}
