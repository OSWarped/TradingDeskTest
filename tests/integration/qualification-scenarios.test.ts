import { expect, it } from 'vitest';
import {
  qualificationScenarios,
  validateQualificationReport,
} from '../../native/wal-owner/qualification-scenarios.js';

function reportFor(runtime: 'installed' | 'attested') {
  const suites = new Map<string, { title: string; status: string }[]>();
  for (const scenario of qualificationScenarios) {
    const tests = suites.get(scenario.file) ?? [];
    tests.push({
      title: scenario.title,
      status: scenario.runtime === 'both' || scenario.runtime === runtime ? 'passed' : 'skipped',
    });
    suites.set(scenario.file, tests);
  }
  return {
    success: true,
    testResults: [...suites].map(([file, assertionResults]) => ({
      name: '/fixture/tests/integration/' + file,
      assertionResults,
    })),
  };
}

it('requires exact scenarios and permits only complementary runtime skips', () => {
  validateQualificationReport(reportFor('installed'), 'installed');
  validateQualificationReport(reportFor('attested'), 'attested');
  const report = reportFor('attested');
  const suite = report.testResults.find((item) => item.name.endsWith('/wal-owner.test.ts'));
  if (!suite) throw new Error('Missing fixture suite');
  const test = suite.assertionResults.pop();
  if (!test) throw new Error('Missing fixture scenario');
  expect(() => {
    validateQualificationReport(report, 'attested');
  }).toThrow();
  suite.assertionResults.push({ ...test, status: 'skipped' });
  expect(() => {
    validateQualificationReport(report, 'attested');
  }).toThrow();
  suite.assertionResults[0] = { ...test, status: 'failed' };
  expect(() => {
    validateQualificationReport(report, 'attested');
  }).toThrow();
  expect(() => {
    validateQualificationReport({}, 'attested');
  }).toThrow();
  suite.assertionResults.length = 0;
  expect(() => {
    validateQualificationReport(report, 'attested');
  }).toThrow();
  for (const exact of [
    'reconciles removed-gap evidence in independent owned processes',
    'masks a 1 MiB generation value at the SQLite result boundary',
    'reconciles oversized-latest-payload evidence in independent owned processes',
    'projects ordinary and oversized quick-check failures without diagnostic text',
    'projects ordinary and oversized foreign-key failures without table names',
  ]) {
    const r3 = reportFor('attested');
    const receipts = r3.testResults.find((item) => item.name.endsWith('/wal-receipts.test.ts'));
    const required = receipts?.assertionResults.find((entry) => entry.title === exact);
    if (!receipts || !required) throw new Error('Missing R3 fixture scenario');
    required.status = 'failed';
    expect(() => {
      validateQualificationReport(r3, 'attested');
    }).toThrow(exact);
    required.status = 'skipped';
    expect(() => {
      validateQualificationReport(r3, 'attested');
    }).toThrow(exact);
    receipts.assertionResults = receipts.assertionResults.filter((entry) => entry.title !== exact);
    expect(() => {
      validateQualificationReport(r3, 'attested');
    }).toThrow(exact);
  }
});
